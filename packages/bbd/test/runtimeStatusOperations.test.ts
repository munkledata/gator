import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import {
    AdminDashboardOperations,
    AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE,
    KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE,
    KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE,
    PERMISSIONS_SUCCESS_FIXTURE,
    PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
    TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE
} from "@bluebubbles/admin-contract";
import { mountFastify } from "../src/api/fastifyAdapter";
import {
    buildAutoStartOperations,
    buildKeepAwakeOperations,
    buildRuntimeStatusOperations,
    buildTlsStatusOperations,
    createRuntimeStatusSnapshotService
} from "../src/api/operations/runtimeStatusOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { IMessageAvailabilityRuntimeStatus } from "../src/private-api/composePrivateApiRuntime";

const logger = createConsoleLogger("runtime-status-operations-test", { level: "fatal" });
const unavailableMessagesHelper = (): IMessageAvailabilityRuntimeStatus => ({
    artifactAvailable: false,
    listening: false,
    connected: false
});

test("runtime snapshots sample only live authorities and preserve truthful unavailable states", () => {
    let configReads = 0;
    let permissionReads = 0;
    const store = new InMemoryConfigStore({ enablePrivateApi: true, enableFtPrivateApi: true });
    const snapshots = createRuntimeStatusSnapshotService({
        messagesHelperStatus: unavailableMessagesHelper,
        hostname: () => "bluebubbles-mac.local",
        chatReader: { detectImessageAccount: () => ({ status: "unavailable" }) },
        configStore: {
            getConfig: () => {
                configReads += 1;
                return store.getConfig();
            }
        },
        permissions: {
            list: () => {
                permissionReads += 1;
                return PERMISSIONS_SUCCESS_FIXTURE.map(item => ({ ...item }));
            }
        }
    });

    assert.deepEqual(snapshots.permissions(), PERMISSIONS_SUCCESS_FIXTURE);
    assert.equal(permissionReads, 1);

    assert.deepEqual(snapshots.privateApiStatus(), {
        ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
        enabled: true,
        ft_enabled: true,
        messages_helper: { state: "unavailable" }
    });
    assert.equal(configReads, 1);

    assert.deepEqual(snapshots.privateApiRequirements(), PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE);
    assert.equal(configReads, 1, "retired-helper requirements do not sample mutable config");
});

test("runtime snapshots keep retired Messages and FaceTime helpers unavailable", () => {
    let configReads = 0;
    const store = new InMemoryConfigStore({ enablePrivateApi: true, enableFtPrivateApi: false });
    const snapshots = createRuntimeStatusSnapshotService({
        messagesHelperStatus: unavailableMessagesHelper,
        hostname: () => "bluebubbles-mac.local",
        chatReader: { detectImessageAccount: () => ({ status: "unavailable" }) },
        configStore: {
            getConfig: () => {
                configReads += 1;
                return store.getConfig();
            }
        },
        permissions: { list: () => [] }
    });

    assert.deepEqual(snapshots.privateApiStatus(), {
        available: false,
        connected: false,
        enabled: true,
        unavailable_reason: "trusted_helper_unavailable",
        ft_available: false,
        ft_connected: false,
        ft_enabled: false,
        ft_unavailable_reason: "trusted_helper_unavailable",
        messages_helper: { state: "unavailable" }
    });
    assert.equal(configReads, 1);

    assert.deepEqual(
        snapshots.privateApiRequirements().map(item => item.pass),
        [false, false, false]
    );
    assert.equal(configReads, 1, "static retirement requirements do not reread config");
});

test("current helper snapshots track authentication separately from legacy settings", async () => {
    let helper = unavailableMessagesHelper();
    let reads = 0;
    const store = new InMemoryConfigStore({ enablePrivateApi: false, enableFtPrivateApi: false });
    const snapshots = createRuntimeStatusSnapshotService({
        hostname: () => "synthetic-mac.local",
        chatReader: { detectImessageAccount: () => ({ status: "unavailable" }) },
        configStore: store,
        permissions: { list: () => [] },
        messagesHelperStatus: () => {
            reads += 1;
            return helper;
        }
    });

    for (const [nextHelper, expectedState] of [
        [{ artifactAvailable: false, listening: false, connected: false }, "unavailable"],
        [{ artifactAvailable: true, listening: false, connected: false }, "not_listening"],
        [{ artifactAvailable: true, listening: true, connected: false }, "waiting_for_authentication"],
        [{ artifactAvailable: true, listening: true, connected: true }, "authenticated"],
        [{ artifactAvailable: true, listening: true, connected: false }, "waiting_for_authentication"]
    ] as const) {
        helper = nextHelper;
        const before = reads;
        const snapshot = snapshots.privateApiStatus();
        assert.equal(reads, before + 1, "each response reads exactly one current transport snapshot");
        assert.deepEqual(snapshot, {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            messages_helper: { state: expectedState }
        });
    }

    helper = { artifactAvailable: true, listening: true, connected: true };
    for (const enabled of [true, false]) {
        await store.setConfig({ enablePrivateApi: enabled, enableFtPrivateApi: enabled });
        const snapshot = snapshots.privateApiStatus();
        assert.equal(snapshot.messages_helper?.state, "authenticated");
        assert.equal(snapshot.enabled, enabled);
        assert.equal(snapshot.ft_enabled, enabled);
        assert.equal(snapshot.available, false);
        assert.equal(snapshot.connected, false);
    }
});

test("runtime identity rereads the hostname and preserves all three live account states", () => {
    let computerId = "first-mac.local";
    let imessageAccount:
        { status: "detected"; address: string } | { status: "not_detected" } | { status: "unavailable" } = {
        status: "detected",
        address: "first@example.test"
    };
    let hostnameReads = 0;
    let accountReads = 0;
    let unrelatedReads = 0;
    const snapshots = createRuntimeStatusSnapshotService({
        messagesHelperStatus: () => {
            unrelatedReads += 1;
            return unavailableMessagesHelper();
        },
        hostname: () => {
            hostnameReads += 1;
            return computerId;
        },
        chatReader: {
            detectImessageAccount: () => {
                accountReads += 1;
                return imessageAccount;
            }
        },
        configStore: {
            getConfig: () => {
                unrelatedReads += 1;
                return new InMemoryConfigStore().getConfig();
            }
        },
        permissions: {
            list: () => {
                unrelatedReads += 1;
                return [];
            }
        }
    });

    assert.deepEqual(snapshots.runtimeIdentity(), {
        computerId: "first-mac.local",
        imessageAccount: { status: "detected", address: "first@example.test" }
    });

    computerId = "second-mac.local";
    imessageAccount = { status: "not_detected" };
    assert.deepEqual(snapshots.runtimeIdentity(), {
        computerId: "second-mac.local",
        imessageAccount: { status: "not_detected" }
    });

    computerId = "third-mac.local";
    imessageAccount = { status: "unavailable" };
    assert.deepEqual(snapshots.runtimeIdentity(), {
        computerId: "third-mac.local",
        imessageAccount: { status: "unavailable" }
    });
    assert.equal(hostnameReads, 3, "every request samples the current hostname once");
    assert.equal(accountReads, 3, "every request samples the current chat.db state once");
    assert.equal(unrelatedReads, 0, "identity reads have no config or permission effect");
});

test("runtime-status routes use the shared descriptors, password auth, and strict results", async () => {
    let identityReads = 0;
    let identityAccountReads = 0;
    let helperReads = 0;
    const snapshots = createRuntimeStatusSnapshotService({
        messagesHelperStatus: () => {
            helperReads += 1;
            return { artifactAvailable: true, listening: true, connected: true };
        },
        hostname: () => {
            identityReads += 1;
            return "bluebubbles-mac.local";
        },
        chatReader: {
            detectImessageAccount: () => {
                identityAccountReads += 1;
                return { status: "detected", address: "person@example.test" };
            }
        },
        configStore: new InMemoryConfigStore(),
        permissions: {
            list: () => PERMISSIONS_SUCCESS_FIXTURE.map(item => ({ ...item }))
        }
    });
    const operations = buildRuntimeStatusOperations({ snapshots });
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
                ...AdminDashboardOperations.getRuntimeIdentity,
                auth: true,
                adminOnly: undefined,
                deviceScopes: undefined
            },
            {
                ...AdminDashboardOperations.getPermissions,
                auth: true,
                adminOnly: undefined,
                deviceScopes: undefined
            },
            {
                ...AdminDashboardOperations.getPrivateApiRequirements,
                auth: true,
                adminOnly: undefined,
                deviceScopes: undefined
            },
            {
                ...AdminDashboardOperations.getPrivateApiStatus,
                auth: true,
                adminOnly: undefined,
                deviceScopes: ["server:read"]
            }
        ].map(({ outputSchema: _outputSchema, ...operation }) => operation)
    );

    const app = Fastify();
    const serverReadToken = `bbd_device_v1_${"S".repeat(43)}`;
    const messagesReadToken = `bbd_device_v1_${"M".repeat(43)}`;
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: {
            password: "pw",
            deviceCredentials: {
                authenticate: token =>
                    token === serverReadToken || token === messagesReadToken
                        ? {
                              credentialId: token === serverReadToken ? "server-reader" : "messages-reader",
                              deviceId: "synthetic-device",
                              scopes: token === serverReadToken ? ["server:read"] : ["messages:read"]
                          }
                        : null,
                authorize: (identity, scopes) => {
                    assert.deepEqual(scopes, ["server:read"]);
                    return { result: identity.credentialId === "server-reader" ? "ok" : "insufficient_scope" };
                }
            }
        }
    });

    try {
        for (const operation of [
            AdminDashboardOperations.getRuntimeIdentity,
            AdminDashboardOperations.getPermissions,
            AdminDashboardOperations.getPrivateApiRequirements,
            AdminDashboardOperations.getPrivateApiStatus
        ]) {
            const denied = await app.inject({ method: "GET", url: operation.path });
            assert.equal(denied.statusCode, 401, `${operation.name} requires authentication`);
        }
        assert.equal(identityReads, 0, "authentication runs before the live identity is read");
        assert.equal(identityAccountReads, 0, "authentication runs before chat.db is read");
        assert.equal(helperReads, 0, "authentication runs before helper status is read");

        const insufficientScope = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getPrivateApiStatus.path,
            headers: { authorization: `Bearer ${messagesReadToken}` }
        });
        assert.equal(insufficientScope.statusCode, 403);
        assert.equal(helperReads, 0, "insufficient device scope cannot sample the helper");

        const malformedStatus = await app.inject({
            method: "GET",
            url: `${AdminDashboardOperations.getPrivateApiStatus.path}?token=PRIVATE_INPUT_CANARY`,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedStatus.statusCode, 400);
        assert.equal(helperReads, 0, "strict inputs are checked before sampling helper status");

        const malformedIdentity = await app.inject({
            method: "GET",
            url: `${AdminDashboardOperations.getRuntimeIdentity.path}?privatePath=PRIVATE_IDENTITY_CANARY`,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedIdentity.statusCode, 400);
        assert.equal(identityReads, 0, "strict input validation runs before the live identity is read");
        assert.equal(identityAccountReads, 0, "strict input validation runs before chat.db is read");
        assert.doesNotMatch(malformedIdentity.body, /PRIVATE_IDENTITY_CANARY/);

        const identity = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getRuntimeIdentity.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(identity.statusCode, 200);
        assert.deepEqual(identity.json().data, {
            computerId: "bluebubbles-mac.local",
            imessageAccount: { status: "detected", address: "person@example.test" }
        });
        assert.equal(identityReads, 1);
        assert.equal(identityAccountReads, 1);

        const permissions = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getPermissions.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(permissions.statusCode, 200);
        assert.deepEqual(permissions.json().data, PERMISSIONS_SUCCESS_FIXTURE);

        const requirements = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getPrivateApiRequirements.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(requirements.statusCode, 200);
        assert.deepEqual(requirements.json().data, PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE);

        const status = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getPrivateApiStatus.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(status.statusCode, 200);
        assert.deepEqual(status.json().data, {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            messages_helper: { state: "authenticated" }
        });
        assert.equal(helperReads, 1);

        const scopedStatus = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getPrivateApiStatus.path,
            headers: { authorization: `Bearer ${serverReadToken}` }
        });
        assert.equal(scopedStatus.statusCode, 200);
        assert.deepEqual(scopedStatus.json().data, status.json().data);
        assert.equal(helperReads, 2, "a server:read device receives the same live status");
    } finally {
        await app.close();
    }
});

test("TLS status is one separately registered password-authenticated runtime snapshot", async () => {
    let reads = 0;
    let result: unknown = structuredClone(TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE);
    const operations = buildTlsStatusOperations({
        tls: {
            status: () => {
                reads += 1;
                return result as typeof TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE;
            }
        }
    });
    assert.equal(operations.length, 1, "the TLS builder remains a separate one-operation registration");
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
                name: "admin-get-tls-status",
                method: "GET",
                path: "/api/v1/tls/status",
                auth: true,
                adminOnly: undefined,
                deviceScopes: ["server:read"]
            }
        ]
    );

    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: { password: "pw" }
    });

    try {
        const denied = await app.inject({ method: "GET", url: "/api/v1/tls/status" });
        assert.equal(denied.statusCode, 401);
        assert.equal(reads, 0, "authentication runs before the live TLS snapshot is read");

        const malformedInput = await app.inject({
            method: "GET",
            url: "/api/v1/tls/status?privatePath=PRIVATE_TLS_INPUT_CANARY",
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedInput.statusCode, 400);
        assert.equal(reads, 0, "strict empty input is checked before the live TLS snapshot is read");
        assert.doesNotMatch(malformedInput.body, /PRIVATE_TLS_INPUT_CANARY/);

        const recovery = await app.inject({
            method: "GET",
            url: "/api/v1/tls/status",
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(recovery.statusCode, 200);
        assert.deepEqual(recovery.json().data, TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE);
        assert.equal(reads, 1);

        result = TLS_RUNTIME_STATUS_FALLBACK_FIXTURE;
        const fallback = await app.inject({
            method: "GET",
            url: "/api/v1/tls/status",
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(fallback.statusCode, 200);
        assert.deepEqual(fallback.json().data, TLS_RUNTIME_STATUS_FALLBACK_FIXTURE);

        result = {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            privatePath: "PRIVATE_TLS_OUTPUT_CANARY"
        };
        const malformedOutput = await app.inject({
            method: "GET",
            url: "/api/v1/tls/status",
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedOutput.statusCode, 500);
        assert.doesNotMatch(malformedOutput.body, /PRIVATE_TLS_OUTPUT_CANARY/);
    } finally {
        await app.close();
    }
});

test("auto-start status is readable while explicit reconcile remains local-admin-only", async () => {
    let statusReads = 0;
    let configuredMethodReads = 0;
    let configuredMethod: "login-item" | "unset" = "unset";
    const applyCalls: Array<"login-item" | "unset"> = [];
    let applyFailure: Error | null = null;
    let applyBarrier: Promise<void> | null = null;
    let announceApply: (() => void) | null = null;
    let statusResult: unknown = structuredClone(AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);
    const operations = buildAutoStartOperations({
        autoStart: {
            apply: async method => {
                applyCalls.push(method);
                announceApply?.();
                if (applyFailure) throw applyFailure;
                if (applyBarrier) await applyBarrier;
            },
            status: () => {
                statusReads += 1;
                if (statusResult instanceof Error) throw statusResult;
                return statusResult as typeof AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE;
            }
        },
        configuredMethod: () => {
            configuredMethodReads += 1;
            return configuredMethod;
        }
    });
    assert.equal(operations.length, 2);
    assert.deepEqual(
        operations.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path,
            auth: operation.auth,
            adminOnly: operation.adminOnly
        })),
        [
            {
                name: "admin-get-auto-start-status",
                method: "GET",
                path: "/api/v1/system/auto-start/status",
                auth: true,
                adminOnly: undefined
            },
            {
                name: "admin-reconcile-auto-start",
                method: "POST",
                path: "/api/v1/admin/system/auto-start/reconcile",
                auth: true,
                adminOnly: true
            }
        ]
    );
    assert.equal(operations[0]?.outputSchema, AdminDashboardOperations.getAutoStartStatus.outputSchema);
    assert.equal(operations[1]?.input, AdminDashboardOperations.reconcileAutoStart.inputSchema);
    assert.equal(operations[1]?.outputSchema, AdminDashboardOperations.reconcileAutoStart.outputSchema);

    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: { password: "pw", localToken: "local-token", uiSessionToken: "ui-token" },
        allowUiSession: true,
        allowLocalAdmin: true
    });

    try {
        const anonymous = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getAutoStartStatus.path
        });
        assert.equal(anonymous.statusCode, 401);
        assert.equal(statusReads, 0, "authentication runs before the Auto Start snapshot is read");

        const malformed = await app.inject({
            method: "GET",
            url: `${AdminDashboardOperations.getAutoStartStatus.path}?privatePath=PRIVATE_AUTO_START_INPUT`,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformed.statusCode, 400);
        assert.equal(statusReads, 0, "strict input validation runs before the Auto Start snapshot is read");
        assert.doesNotMatch(malformed.body, /PRIVATE_AUTO_START_INPUT/);

        for (const headers of [
            { authorization: "Bearer pw" },
            { "x-bbd-ui-session": "ui-token" },
            { "x-bbd-local-auth": "local-token" }
        ]) {
            const response = await app.inject({
                method: "GET",
                url: AdminDashboardOperations.getAutoStartStatus.path,
                headers
            });
            assert.equal(response.statusCode, 200);
            assert.deepEqual(response.json().data, AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);
        }
        assert.equal(statusReads, 3, "each authenticated request reads one latest snapshot");

        statusResult = {
            ...AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE,
            executablePath: "PRIVATE_AUTO_START_OUTPUT"
        };
        const malformedOutput = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getAutoStartStatus.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedOutput.statusCode, 500);
        assert.doesNotMatch(malformedOutput.body, /PRIVATE_AUTO_START_OUTPUT/);

        statusResult = new Error("PRIVATE_AUTO_START_STATUS_FAILURE");
        const failedRead = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getAutoStartStatus.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(failedRead.statusCode, 500);
        assert.doesNotMatch(failedRead.body, /PRIVATE_AUTO_START_STATUS_FAILURE/);
        assert.equal(statusReads, 5);

        for (const headers of [undefined, { authorization: "Bearer pw" }, { "x-bbd-ui-session": "ui-token" }]) {
            const denied = await app.inject({
                method: "POST",
                url: AdminDashboardOperations.reconcileAutoStart.path,
                headers,
                payload: {}
            });
            assert.equal(denied.statusCode, headers === undefined ? 401 : 403);
        }
        assert.deepEqual(applyCalls, [], "untrusted reconcile requests cannot reach Auto Start");
        assert.equal(configuredMethodReads, 0, "untrusted reconcile requests cannot read saved config");

        const malformedReconcile = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.reconcileAutoStart.path,
            headers: { "x-bbd-local-auth": "local-token" },
            payload: { method: "unset", privatePath: "PRIVATE_AUTO_START_RECONCILE_INPUT" }
        });
        assert.equal(malformedReconcile.statusCode, 400);
        assert.deepEqual(applyCalls, [], "strict input validation runs before Auto Start admission");
        assert.equal(configuredMethodReads, 0, "the request body cannot select or trigger a config read");
        assert.doesNotMatch(malformedReconcile.body, /PRIVATE_AUTO_START_RECONCILE_INPUT/);

        for (const payload of ["null", "[]", "false"]) {
            const malformedTopLevel = await app.inject({
                method: "POST",
                url: AdminDashboardOperations.reconcileAutoStart.path,
                headers: {
                    "x-bbd-local-auth": "local-token",
                    "content-type": "application/json"
                },
                payload
            });
            assert.equal(malformedTopLevel.statusCode, 400, `${payload} is not an empty object request`);
        }
        assert.deepEqual(applyCalls, [], "non-object JSON cannot reach Auto Start admission");
        assert.equal(configuredMethodReads, 0);

        statusResult = { configuredMethod: "login-item", state: "enabled_next_login" };
        configuredMethod = "login-item";
        let releaseApply!: () => void;
        let markApplyStarted!: () => void;
        const applyStarted = new Promise<void>(resolve => {
            markApplyStarted = resolve;
        });
        announceApply = markApplyStarted;
        applyBarrier = new Promise<void>(resolve => {
            releaseApply = resolve;
        });
        let reconcileSettled = false;
        const reconcileRequest = app
            .inject({
                method: "POST",
                url: AdminDashboardOperations.reconcileAutoStart.path,
                headers: { "x-bbd-local-auth": "local-token" },
                payload: {}
            })
            .then(response => {
                reconcileSettled = true;
                return response;
            });
        await applyStarted;
        assert.equal(reconcileSettled, false, "the response waits for the admitted reconciliation");
        assert.deepEqual(applyCalls, ["login-item"], "one request admits the canonical saved method once");
        assert.equal(configuredMethodReads, 1);
        assert.equal(statusReads, 5, "status is read only after apply settles");
        releaseApply();

        const reconciled = await reconcileRequest;
        assert.equal(reconciled.statusCode, 200);
        assert.deepEqual(reconciled.json().data, {
            configuredMethod: "login-item",
            state: "enabled_next_login"
        });
        assert.equal(statusReads, 6);
        applyBarrier = null;
        announceApply = null;

        applyFailure = new Error("PRIVATE_AUTO_START_RECONCILE_FAILURE");
        const rejected = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.reconcileAutoStart.path,
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(rejected.statusCode, 500);
        assert.doesNotMatch(rejected.body, /PRIVATE_AUTO_START_RECONCILE_FAILURE/);
        assert.deepEqual(applyCalls, ["login-item", "login-item"]);
        assert.equal(configuredMethodReads, 2);
        assert.equal(statusReads, 6, "a rejected apply cannot publish a second response snapshot");
    } finally {
        await app.close();
    }
});

test("keep-awake status is password-readable while reconcile remains local-admin-only", async () => {
    let statusReads = 0;
    let reconcileCalls = 0;
    let statusResult: unknown = structuredClone(KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE);
    let reconcileResult: unknown = structuredClone(KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE);
    const operations = buildKeepAwakeOperations({
        keepAwake: {
            status: () => {
                statusReads += 1;
                return statusResult as typeof KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE;
            },
            reconcile: async () => {
                reconcileCalls += 1;
                if (reconcileResult instanceof Error) throw reconcileResult;
                return reconcileResult as typeof KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE;
            }
        }
    });
    assert.equal(operations.length, 2);
    assert.deepEqual(
        operations.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path,
            auth: operation.auth,
            adminOnly: operation.adminOnly
        })),
        [
            {
                name: "admin-get-keep-awake-status",
                method: "GET",
                path: "/api/v1/system/keep-awake/status",
                auth: true,
                adminOnly: undefined
            },
            {
                name: "admin-reconcile-keep-awake",
                method: "POST",
                path: "/api/v1/admin/system/keep-awake/reconcile",
                auth: true,
                adminOnly: true
            }
        ]
    );
    assert.equal(operations[0]?.outputSchema, AdminDashboardOperations.getKeepAwakeStatus.outputSchema);
    assert.equal(operations[1]?.input, AdminDashboardOperations.reconcileKeepAwake.inputSchema);
    assert.equal(operations[1]?.outputSchema, AdminDashboardOperations.reconcileKeepAwake.outputSchema);

    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: { password: "pw", localToken: "local-token", uiSessionToken: "ui-token" },
        allowUiSession: true,
        allowLocalAdmin: true
    });

    try {
        const anonymousGet = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getKeepAwakeStatus.path
        });
        assert.equal(anonymousGet.statusCode, 401);
        assert.equal(statusReads, 0, "authentication runs before the keep-awake snapshot is read");

        const malformedGet = await app.inject({
            method: "GET",
            url: `${AdminDashboardOperations.getKeepAwakeStatus.path}?privatePath=PRIVATE_KEEP_AWAKE_INPUT`,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedGet.statusCode, 400);
        assert.equal(statusReads, 0, "strict input validation runs before the keep-awake snapshot is read");
        assert.doesNotMatch(malformedGet.body, /PRIVATE_KEEP_AWAKE_INPUT/);

        const passwordGet = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getKeepAwakeStatus.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(passwordGet.statusCode, 200);
        assert.deepEqual(passwordGet.json().data, KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE);
        assert.equal(statusReads, 1);
        assert.equal(reconcileCalls, 0, "the read-only endpoint cannot reconcile the supervisor");

        const uiGet = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getKeepAwakeStatus.path,
            headers: { "x-bbd-ui-session": "ui-token" }
        });
        assert.equal(uiGet.statusCode, 200);
        assert.equal(statusReads, 2);

        statusResult = {
            ...KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE,
            rawError: "PRIVATE_KEEP_AWAKE_OUTPUT"
        };
        const malformedOutput = await app.inject({
            method: "GET",
            url: AdminDashboardOperations.getKeepAwakeStatus.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(malformedOutput.statusCode, 500);
        assert.doesNotMatch(malformedOutput.body, /PRIVATE_KEEP_AWAKE_OUTPUT/);

        for (const headers of [undefined, { authorization: "Bearer pw" }, { "x-bbd-ui-session": "ui-token" }]) {
            const denied = await app.inject({
                method: "POST",
                url: AdminDashboardOperations.reconcileKeepAwake.path,
                headers,
                payload: {}
            });
            assert.equal(denied.statusCode, headers === undefined ? 401 : 403);
        }
        assert.equal(reconcileCalls, 0, "untrusted reconcile requests cannot reach the supervisor");

        const malformedReconcile = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.reconcileKeepAwake.path,
            headers: { "x-bbd-local-auth": "local-token" },
            payload: { privatePath: "PRIVATE_KEEP_AWAKE_RECONCILE_INPUT" }
        });
        assert.equal(malformedReconcile.statusCode, 400);
        assert.equal(reconcileCalls, 0, "strict input validation runs before reconciliation");
        assert.doesNotMatch(malformedReconcile.body, /PRIVATE_KEEP_AWAKE_RECONCILE_INPUT/);

        const reconciled = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.reconcileKeepAwake.path,
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(reconciled.statusCode, 200);
        assert.deepEqual(reconciled.json().data, KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE);
        assert.equal(reconcileCalls, 1);
        assert.equal(statusReads, 3, "reconcile returns its own snapshot without a second status read");

        reconcileResult = new Error("PRIVATE_KEEP_AWAKE_RECONCILE_FAILURE");
        const rejected = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.reconcileKeepAwake.path,
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(rejected.statusCode, 500);
        assert.doesNotMatch(rejected.body, /PRIVATE_KEEP_AWAKE_RECONCILE_FAILURE/);
    } finally {
        await app.close();
    }
});
