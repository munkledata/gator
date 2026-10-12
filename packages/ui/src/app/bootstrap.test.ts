import { configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetConfigSnapshot, mockAdminGetConfig, mockIsAdminRouteBridgeAvailable } = vi.hoisted(() => ({
    mockGetConfigSnapshot: vi.fn(),
    mockAdminGetConfig: vi.fn(),
    mockIsAdminRouteBridgeAvailable: vi.fn<() => boolean>(() => true)
}));

vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return {
        ...actual,
        isAdminRouteBridgeAvailable: mockIsAdminRouteBridgeAvailable
    };
});

vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        getConfigSnapshot: mockGetConfigSnapshot,
        getConfig: mockAdminGetConfig
    }
}));

vi.mock("./utils/IpcUtils", () => ({
    checkPermissions: vi.fn(),
    getAlerts: vi.fn(),
    getDevices: vi.fn(),
    getPrivateApiRequirements: vi.fn(),
    updateConfig: vi.fn()
}));
vi.mock("./utils/WebhooksApi", () => ({ listWebhooks: vi.fn() }));

import { SANITIZED_CONFIG_FIXTURE, type ConfigSnapshotResult } from "@bluebubbles/admin-contract";
import {
    checkPermissions,
    getAlerts,
    getDevices,
    getPrivateApiRequirements,
    updateConfig
} from "./utils/IpcUtils";
import { listWebhooks } from "./utils/WebhooksApi";
import BootstrapReducer, {
    acceptLiveVersionedConfigSnapshot,
    bootstrapApplication,
    BOOTSTRAP_RESOURCE_TIMEOUT_MS,
    refreshAlertsFromEvent,
    resourceFailed,
    resourceSucceeded,
    selectBootstrapPhase,
    selectFailedBootstrapResources,
    selectProblemBootstrapResources
} from "./bootstrap";
import { createConfigPersistenceListener, serverConfigSnapshotReceived } from "./configPersistence";
import type { ConfigValueMap } from "./configContract";
import ConfigReducer, { setConfig } from "./slices/ConfigSlice";
import ConfigMutationReducer from "./slices/ConfigMutationSlice";
import DevicesReducer from "./slices/DevicesSlice";
import NotificationsReducer, { add as addAlertLocally, addAll as addAlertsLocally } from "./slices/NotificationsSlice";
import RuntimeStatusReducer from "./slices/RuntimeStatusSlice";
import WebhooksReducer from "./slices/WebhooksSlice";

const mockGetDevices = vi.mocked(getDevices);
const mockGetAlerts = vi.mocked(getAlerts);
const mockGetPrivateApiRequirements = vi.mocked(getPrivateApiRequirements);
const mockCheckPermissions = vi.mocked(checkPermissions);
const mockUpdateConfig = vi.mocked(updateConfig);
const mockListWebhooks = vi.mocked(listWebhooks);

const validConfigSnapshot = () =>
    ({
        config_schema_version: 1,
        setup_state: "complete",
        socket_port: 1234,
        server_address: "",
        auto_caffeinate: false,
        enable_private_api: false,
        tunnel_provider: "none",
        tls_enabled: false,
        rcs_enabled: false,
        message_backup_enabled: false,
        tutorial_is_done: true,
        notifications: {
            defaultProvider: "fcm",
            fcm: { enabled: true },
            webpush: { enabled: false }
        }
    }) satisfies Partial<ConfigValueMap>;

const alertSnapshot = (id: string, message: string, created: number) => ({
    id,
    type: "warn",
    value: message,
    created,
    isRead: false
});

const notificationItem = (id: string, message: string, timestamp: number) => ({
    id,
    type: "warn",
    message,
    timestamp: new Date(timestamp),
    read: false
});

// Two daemon boots ("generations"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";
const GEN_B = "22222222-2222-4222-8222-222222222222";

// What the daemon's GET /api/v1/config/snapshot and its live config-snapshot event carry.
const versionedSnapshot = (
    generation: string,
    revision: number,
    overrides: Partial<ConfigSnapshotResult["config"]> = {}
): ConfigSnapshotResult => ({
    authority: { generation, revision },
    config: { ...SANITIZED_CONFIG_FIXTURE, ...overrides }
});

// The default startup read: revision 1 of generation A, for a Mac that finished setup.
const startupSnapshot = (): ConfigSnapshotResult =>
    versionedSnapshot(GEN_A, 1, { setupState: "complete", tutorialIsDone: true, tutorial_is_done: true });

// A snapshot that also carries a field this dashboard does not know.
const withUnknownField = (snapshot: ConfigSnapshotResult): ConfigSnapshotResult => ({
    ...snapshot,
    config: { ...snapshot.config, removed_plugin_setting: "stale" } as ConfigSnapshotResult["config"]
});

const makeStore = () => {
    const configPersistence = createConfigPersistenceListener();
    return configureStore({
        reducer: {
            bootstrap: BootstrapReducer,
            config: ConfigReducer,
            configMutations: ConfigMutationReducer,
            deviceStore: DevicesReducer,
            notificationStore: NotificationsReducer,
            runtimeStatus: RuntimeStatusReducer,
            webhookStore: WebhooksReducer
        },
        middleware: getDefaultMiddleware =>
            getDefaultMiddleware({
                serializableCheck: false
            }).prepend(configPersistence.middleware)
    });
};

const deferred = <T>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
};

beforeEach(() => {
    vi.resetAllMocks();
    mockIsAdminRouteBridgeAvailable.mockReturnValue(true);
    mockGetConfigSnapshot.mockResolvedValue(startupSnapshot());
    mockGetDevices.mockResolvedValue([]);
    mockGetAlerts.mockResolvedValue([]);
    mockGetPrivateApiRequirements.mockResolvedValue([]);
    mockCheckPermissions.mockResolvedValue([]);
    mockUpdateConfig.mockResolvedValue(validConfigSnapshot());
    mockListWebhooks.mockResolvedValue([]);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("application bootstrap coordinator", () => {
    it("starts every resource once under Strict Mode and withholds setup state until config is ready", async () => {
        const config = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(config.promise);
        const store = makeStore();

        const first = store.dispatch(bootstrapApplication());
        const strictModeReplay = store.dispatch(bootstrapApplication());
        await Promise.resolve();

        expect(selectBootstrapPhase(store.getState())).toBe("loading");
        expect(store.getState().config.setup_state).toBeUndefined();
        expect(store.getState().config.tutorial_is_done).toBeUndefined();
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(mockGetDevices).toHaveBeenCalledTimes(1);
        expect(mockGetAlerts).toHaveBeenCalledTimes(1);
        expect(mockListWebhooks).toHaveBeenCalledTimes(1);
        expect(mockGetPrivateApiRequirements).toHaveBeenCalledTimes(1);
        expect(mockCheckPermissions).toHaveBeenCalledTimes(1);
        config.resolve(startupSnapshot());
        await Promise.all([first, strictModeReplay]);

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().config.config_schema_version).toBe(1);
        expect(store.getState().config.setup_state).toBe("complete");
        expect(store.getState().config.tutorial_is_done).toBe(true);
    });

    it("normalizes the first-class REST response before configuration enters dashboard state", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 1, {
                setupState: "complete",
                socketPort: 2468,
                serverAddress: "https://example.test",
                tutorialIsDone: true,
                tutorial_is_done: true
            })
        );
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().config).toMatchObject({
            config_schema_version: 1,
            setup_state: "complete",
            socket_port: 2468,
            server_address: "https://example.test",
            tutorial_is_done: true
        });
        expect("configSchemaVersion" in store.getState().config).toBe(false);
        expect("setupState" in store.getState().config).toBe(false);
        expect("socketPort" in store.getState().config).toBe(false);
        expect("tutorialIsDone" in store.getState().config).toBe(false);
    });

    it("starts normally with reviewed historical config aliases and nullable proxy state", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 1, {
                autoStartMethod: "unset",
                tunnelProvider: "lan",
                proxyService: "Zrok",
                auto_start_method: "launch-agent",
                tunnel_provider: "cloudflare",
                proxy_service: null
            })
        );
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "ready",
            error: null,
            diagnostics: []
        });
        expect(store.getState().config).toMatchObject({
            auto_start_method: "login-item",
            tunnel_provider: "none",
            proxy_service: "Zrok"
        });
    });

    it("blocks onboarding when the server returns a future config version", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce({
            authority: { generation: GEN_A, revision: 1 },
            config: { ...SANITIZED_CONFIG_FIXTURE, configSchemaVersion: 2 }
        });
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("error");
        expect(selectFailedBootstrapResources(store.getState())).toEqual(["config"]);
        expect(store.getState().bootstrap.resources.config.status).toBe("retryable-error");
        expect(store.getState().config.setup_state).toBeUndefined();
        expect(store.getState().config.tutorial_is_done).toBeUndefined();
    });

    it.each([
        ["config_schema_version", "configSchemaVersion"],
        ["setup_state", "setupState"]
    ] as const)(
        "blocks onboarding when authoritative metadata %s is missing despite the legacy tutorial value",
        async (_dashboardKey, snapshotKey) => {
            // The shared fixture has setup "required" and tutorial_is_done false.
            const snapshot = versionedSnapshot(GEN_A, 1);
            Reflect.deleteProperty(snapshot.config, snapshotKey);
            mockGetConfigSnapshot.mockResolvedValueOnce(snapshot);
            const store = makeStore();

            await store.dispatch(bootstrapApplication());

            expect(selectBootstrapPhase(store.getState())).toBe("error");
            expect(selectFailedBootstrapResources(store.getState())).toEqual(["config"]);
            expect(store.getState().bootstrap.resources.config.status).toBe("retryable-error");
            expect(store.getState().config.setup_state).toBeUndefined();
            expect(store.getState().config.tutorial_is_done).toBeUndefined();
        }
    );

    it("still starts untouched resources when an event reports a failure before bootstrap", async () => {
        const store = makeStore();
        store.dispatch(resourceSucceeded({ resource: "devices" }));
        store.dispatch(resourceFailed({ resource: "alerts", error: "Could not load server alerts." }));

        expect(selectBootstrapPhase(store.getState())).toBe("loading");
        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(mockGetAlerts).toHaveBeenCalledTimes(1);
        expect(mockGetDevices).not.toHaveBeenCalled();
    });

    it("recovers an alert bootstrap failure from a successful live refresh", async () => {
        mockGetAlerts.mockRejectedValueOnce(new Error("initial alert failure"));
        const store = makeStore();
        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("degraded");
        expect(store.getState().bootstrap.resources.alerts.status).toBe("retryable-error");

        mockGetAlerts.mockResolvedValueOnce([alertSnapshot("live-alert", "Refreshed warning", 1_800_000_000_000)]);
        await store.dispatch(refreshAlertsFromEvent());

        expect(store.getState().notificationStore.notifications).toEqual([
            {
                id: "live-alert",
                type: "warn",
                message: "Refreshed warning",
                timestamp: new Date(1_800_000_000_000),
                read: false
            }
        ]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
        expect(store.getState().bootstrap.alertsRevision).toBe(1);
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(mockGetAlerts).toHaveBeenCalledTimes(2);
    });

    it("preserves existing alerts and reports a private-safe live refresh failure", async () => {
        mockGetAlerts.mockResolvedValueOnce([alertSnapshot("existing-alert", "Existing warning", 1_800_000_000_000)]);
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        mockGetAlerts.mockRejectedValueOnce(new Error("private transport detail"));

        await store.dispatch(refreshAlertsFromEvent());

        expect(store.getState().notificationStore.notifications).toEqual([
            {
                id: "existing-alert",
                type: "warn",
                message: "Existing warning",
                timestamp: new Date(1_800_000_000_000),
                read: false
            }
        ]);
        expect(store.getState().bootstrap.resources.alerts).toMatchObject({
            status: "retryable-error",
            retrying: false,
            error: "Could not load server alerts.",
            diagnostics: ["startup.alerts.load_failed"]
        });
        expect(store.getState().bootstrap.alertsRevision).toBe(0);
        expect(selectFailedBootstrapResources(store.getState())).toContain("alerts");
        expect(JSON.stringify(store.getState())).not.toContain("private transport detail");
    });

    it("keeps a newer live alert refresh when an older startup read resolves", async () => {
        const startupAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts
            .mockReturnValueOnce(startupAlerts.promise)
            .mockResolvedValueOnce([alertSnapshot("live-alert", "Refreshed warning", 1_800_000_000_000)]);
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await store.dispatch(refreshAlertsFromEvent());
        startupAlerts.resolve([alertSnapshot("stale-alert", "Stale startup warning", 1_700_000_000_000)]);
        await bootstrap;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["live-alert"]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
    });

    it("keeps a newer live alert refresh when an older startup read rejects", async () => {
        const startupAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts
            .mockReturnValueOnce(startupAlerts.promise)
            .mockResolvedValueOnce([alertSnapshot("live-alert", "Refreshed warning", 1_800_000_000_000)]);
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await store.dispatch(refreshAlertsFromEvent());
        startupAlerts.reject(new Error("stale private startup failure"));
        await bootstrap;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["live-alert"]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
        expect(JSON.stringify(store.getState())).not.toContain("stale private startup failure");
    });

    it("keeps the newer of two live alert refreshes when the older one resolves last", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const olderAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts
            .mockReturnValueOnce(olderAlerts.promise)
            .mockResolvedValueOnce([alertSnapshot("newer-alert", "Newer refresh warning", 1_800_000_000_000)]);

        const olderRefresh = store.dispatch(refreshAlertsFromEvent());
        const newerRefresh = store.dispatch(refreshAlertsFromEvent());
        await newerRefresh;
        olderAlerts.resolve([alertSnapshot("older-alert", "Older refresh warning", 1_700_000_000_000)]);
        await olderRefresh;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["newer-alert"]);
        expect(store.getState().bootstrap.alertsRevision).toBe(1);
        expect(store.getState().bootstrap.alertsRefreshRequestRevision).toBe(2);
        expect(store.getState().bootstrap.resources.alerts.status).toBe("ready");
    });

    it("does not let an older live alert rejection regress a newer refresh", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const olderAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts
            .mockReturnValueOnce(olderAlerts.promise)
            .mockResolvedValueOnce([alertSnapshot("newer-alert", "Newer refresh warning", 1_800_000_000_000)]);

        const olderRefresh = store.dispatch(refreshAlertsFromEvent());
        const newerRefresh = store.dispatch(refreshAlertsFromEvent());
        await newerRefresh;
        olderAlerts.reject(new Error("older private refresh failure"));
        await olderRefresh;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["newer-alert"]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
        expect(JSON.stringify(store.getState())).not.toContain("older private refresh failure");
    });

    it("keeps a newer live alert refresh when an older startup read times out", async () => {
        vi.useFakeTimers();
        mockGetAlerts
            .mockReturnValueOnce(new Promise(() => undefined))
            .mockResolvedValueOnce([alertSnapshot("live-alert", "Refreshed warning", 1_800_000_000_000)]);
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await store.dispatch(refreshAlertsFromEvent());
        await vi.advanceTimersByTimeAsync(BOOTSTRAP_RESOURCE_TIMEOUT_MS);
        await bootstrap;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["live-alert"]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
    });

    it("does not let a malformed live alert refresh fence a valid startup response", async () => {
        const startupAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts
            .mockReturnValueOnce(startupAlerts.promise)
            .mockRejectedValueOnce(new Error("invalid alert response"));
        const store = makeStore();
        store.dispatch(
            addAlertLocally({
                id: "existing-alert",
                type: "warn",
                message: "Existing warning",
                timestamp: new Date(1_700_000_000_000),
                read: false
            })
        );

        const bootstrap = store.dispatch(bootstrapApplication());
        await store.dispatch(refreshAlertsFromEvent());

        expect(store.getState().bootstrap.alertsRevision).toBe(0);
        expect(store.getState().bootstrap.resources.alerts.status).toBe("retryable-error");
        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["existing-alert"]);

        startupAlerts.resolve([alertSnapshot("startup-alert", "Valid startup warning", 1_800_000_000_000)]);
        await bootstrap;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual([
            "startup-alert",
            "existing-alert"
        ]);
        expect(store.getState().bootstrap.resources.alerts).toEqual({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
    });

    it("preserves only new-alert arrivals across an older full-list replacement", async () => {
        const startupAlerts = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        const liveSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(startupAlerts.promise).mockReturnValueOnce(liveSnapshot.promise);
        const store = makeStore();
        store.dispatch(addAlertsLocally([notificationItem("prior-alert", "Prior warning", 1_600_000_000_000)]));

        const bootstrap = store.dispatch(bootstrapApplication());
        const refresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("new-alert", "New live warning", 1_900_000_000_000)));
        startupAlerts.resolve([alertSnapshot("startup-alert", "Stale startup warning", 1_700_000_000_000)]);
        await bootstrap;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual([
            "new-alert",
            "startup-alert",
            "prior-alert"
        ]);

        liveSnapshot.resolve([alertSnapshot("snapshot-alert", "Current snapshot warning", 1_800_000_000_000)]);
        await refresh;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual([
            "new-alert",
            "snapshot-alert"
        ]);
        expect(store.getState().bootstrap.liveAlertMarkers).toEqual([]);
        expect(store.getState().bootstrap.resources.alerts.status).toBe("ready");
    });

    it("deduplicates a preserved live alert against snapshot authority", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const liveSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(liveSnapshot.promise);

        const refresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("shared-alert", "Event warning", 1_900_000_000_000)));
        liveSnapshot.resolve([
            {
                ...alertSnapshot("shared-alert", "Snapshot warning", 1_800_000_000_000),
                isRead: true
            }
        ]);
        await refresh;

        expect(store.getState().notificationStore.notifications).toEqual([
            {
                id: "shared-alert",
                type: "warn",
                message: "Snapshot warning",
                timestamp: new Date(1_800_000_000_000),
                read: true
            }
        ]);
    });

    it("uses the newest refresh admission boundary for live alert preservation", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const olderSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        const newerSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(olderSnapshot.promise).mockReturnValueOnce(newerSnapshot.promise);

        const olderRefresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("before-newest", "Before newest request", 1_800_000_000_000)));
        const newerRefresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("after-newest", "After newest request", 1_900_000_000_000)));

        newerSnapshot.resolve([]);
        await newerRefresh;
        olderSnapshot.resolve([alertSnapshot("older-snapshot", "Older snapshot warning", 1_700_000_000_000)]);
        await olderRefresh;

        expect(store.getState().notificationStore.notifications.map(item => item.id)).toEqual(["after-newest"]);
        expect(store.getState().bootstrap.alertsRevision).toBe(1);
        expect(store.getState().bootstrap.alertsRefreshRequestRevision).toBe(2);
    });

    it("retains a post-request live alert within the newest-25 list cap", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const liveSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(liveSnapshot.promise);

        const refresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("new-alert", "Newest live warning", 2_000_000_000_000)));
        liveSnapshot.resolve(
            Array.from({ length: 25 }, (_, index) =>
                alertSnapshot(`snapshot-${index}`, `Snapshot warning ${index}`, 1_900_000_000_000 - index)
            )
        );
        await refresh;

        const ids = store.getState().notificationStore.notifications.map(item => item.id);
        expect(ids).toHaveLength(25);
        expect(ids[0]).toBe("new-alert");
        expect(ids).not.toContain("snapshot-24");
    });

    it("does not evict a visible marker for an out-of-order twenty-sixth event", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        const liveSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(liveSnapshot.promise);

        const refresh = store.dispatch(refreshAlertsFromEvent());
        for (let index = 0; index < 25; index += 1) {
            store.dispatch(
                addAlertLocally(
                    notificationItem(`retained-${index}`, `Retained warning ${index}`, 1_900_000_000_000 + index)
                )
            );
        }
        store.dispatch(addAlertLocally(notificationItem("too-old", "Out-of-order old warning", 1_000_000_000_000)));
        expect(store.getState().notificationStore.notifications.map(item => item.id)).not.toContain("too-old");

        liveSnapshot.resolve([]);
        await refresh;

        const ids = store.getState().notificationStore.notifications.map(item => item.id);
        expect(ids).toHaveLength(25);
        expect(ids).toContain("retained-0");
        expect(ids).not.toContain("too-old");
    });

    it("does not let a rejected duplicate marker displace a genuine live alert", async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        store.dispatch(addAlertsLocally([notificationItem("existing-old", "Existing warning", 1_000_000_000_000)]));
        const liveSnapshot = deferred<Awaited<ReturnType<typeof getAlerts>>>();
        mockGetAlerts.mockReturnValueOnce(liveSnapshot.promise);

        const refresh = store.dispatch(refreshAlertsFromEvent());
        store.dispatch(addAlertLocally(notificationItem("existing-old", "Rejected duplicate", 3_000_000_000_000)));
        for (let index = 0; index < 25; index += 1) {
            store.dispatch(
                addAlertLocally(
                    notificationItem(`genuine-${index}`, `Genuine warning ${index}`, 2_000_000_000_000 + index)
                )
            );
        }

        expect(store.getState().notificationStore.notifications.map(item => item.id)).not.toContain("existing-old");
        liveSnapshot.resolve([]);
        await refresh;

        const ids = store.getState().notificationStore.notifications.map(item => item.id);
        expect(ids).toHaveLength(25);
        expect(ids).toEqual(Array.from({ length: 25 }, (_, index) => `genuine-${24 - index}`));
    });

    it("blocks on a config failure, then retries only that resource", async () => {
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("private transport detail"));
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("error");
        expect(selectFailedBootstrapResources(store.getState())).toEqual(["config"]);
        expect(store.getState().config.tutorial_is_done).toBeUndefined();
        expect(store.getState().bootstrap.resources.config.error).not.toContain("private transport detail");

        await store.dispatch(bootstrapApplication(["config"]));

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(2);
        expect(mockGetDevices).toHaveBeenCalledTimes(1);
    });

    it("recovers a failed config load from a valid live snapshot without another read", async () => {
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("temporary startup failure"));
        const store = makeStore();

        await store.dispatch(bootstrapApplication());
        expect(selectBootstrapPhase(store.getState())).toBe("error");

        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { socketPort: 4321 })));

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().config.socket_port).toBe(4321);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "ready",
            retrying: false,
            error: null,
            diagnostics: []
        });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("uses a valid live snapshot received before bootstrap and loads only untouched resources", async () => {
        const store = makeStore();
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { socketPort: 4321 })));

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().config.socket_port).toBe(4321);
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
        expect(mockGetDevices).toHaveBeenCalledTimes(1);
        expect(mockGetAlerts).toHaveBeenCalledTimes(1);
        expect(mockListWebhooks).toHaveBeenCalledTimes(1);
        expect(mockGetPrivateApiRequirements).toHaveBeenCalledTimes(1);
        expect(mockCheckPermissions).toHaveBeenCalledTimes(1);
    });

    it("keeps a newer live snapshot when an older startup read resolves", async () => {
        const startupConfig = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(startupConfig.promise);
        const store = makeStore();

        const first = store.dispatch(bootstrapApplication());
        const strictModeReplay = store.dispatch(bootstrapApplication());
        await Promise.resolve();
        store.dispatch(
            acceptLiveVersionedConfigSnapshot(withUnknownField(versionedSnapshot(GEN_A, 2, { socketPort: 4321 })))
        );

        // The startup read was sent first but answers last. Its later revision is on purpose: the
        // revision check alone would accept it, so only the startup fence keeps the live snapshot.
        startupConfig.resolve(versionedSnapshot(GEN_A, 3, { socketPort: 9999 }));
        await Promise.all([first, strictModeReplay]);

        expect(store.getState().config.socket_port).toBe(4321);
        expect("removed_plugin_setting" in store.getState().config).toBe(false);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            error: null,
            diagnostics: ["Ignored 1 unsupported config-snapshot field"]
        });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("keeps a newer live snapshot when an older startup read rejects", async () => {
        const startupConfig = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(startupConfig.promise);
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await Promise.resolve();
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { socketPort: 4321 })));
        startupConfig.reject(new Error("stale startup failure"));
        await bootstrap;

        expect(store.getState().config.socket_port).toBe(4321);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "ready",
            error: null,
            diagnostics: []
        });
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
    });

    it("keeps a newer live snapshot when an older startup read times out", async () => {
        vi.useFakeTimers();
        mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await Promise.resolve();
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { socketPort: 4321 })));
        await vi.advanceTimersByTimeAsync(BOOTSTRAP_RESOURCE_TIMEOUT_MS);
        await bootstrap;

        expect(store.getState().config.socket_port).toBe(4321);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "ready",
            error: null,
            diagnostics: []
        });
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
    });

    it("does not let an invalid live snapshot fence a valid startup response", async () => {
        const startupConfig = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(startupConfig.promise);
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await Promise.resolve();
        store.dispatch(
            acceptLiveVersionedConfigSnapshot({
                authority: { generation: GEN_A, revision: 2 },
                config: { socket_port: 4321 }
            } as never)
        );

        expect(store.getState().bootstrap.configRevision).toBe(0);
        expect(store.getState().bootstrap.configAuthorityFenceRevision).toBe(0);
        expect(store.getState().bootstrap.resources.config.diagnostics).toContain(
            "startup.config.invalid_versioned_update_ignored"
        );

        startupConfig.resolve(startupSnapshot());
        await bootstrap;

        expect(store.getState().config.socket_port).toBe(1234);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "ready",
            error: null,
            diagnostics: []
        });
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
    });

    it("keeps the reviewed wait-all policy after config becomes ready", async () => {
        const webhooks = deferred<Awaited<ReturnType<typeof listWebhooks>>>();
        mockListWebhooks.mockReturnValueOnce(webhooks.promise);
        const store = makeStore();
        let settled = false;

        expect(BOOTSTRAP_RESOURCE_TIMEOUT_MS).toBe(15_000);

        const bootstrap = store.dispatch(bootstrapApplication()).then(() => {
            settled = true;
        });
        await vi.waitFor(() => {
            expect(store.getState().bootstrap.resources.config.status).toBe("ready");
        });

        expect(selectBootstrapPhase(store.getState())).toBe("loading");
        expect(settled).toBe(false);

        webhooks.resolve([]);
        await bootstrap;

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(settled).toBe(true);
    });

    it("treats desktop-only webhook bootstrap as inapplicable without the Electron bridge", async () => {
        mockIsAdminRouteBridgeAvailable.mockReturnValue(false);
        mockListWebhooks.mockRejectedValueOnce(new Error("must not be requested remotely"));
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(mockListWebhooks).not.toHaveBeenCalled();
        expect(store.getState().bootstrap.resources.webhooks).toMatchObject({
            status: "ready",
            error: null,
            diagnostics: []
        });
        expect(selectProblemBootstrapResources(store.getState())).toEqual([]);
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
    });

    it("waits through the reviewed deadline before degrading a hung non-critical resource", async () => {
        vi.useFakeTimers();
        mockListWebhooks.mockReturnValueOnce(new Promise(() => undefined));
        const store = makeStore();

        const bootstrap = store.dispatch(bootstrapApplication());
        await vi.advanceTimersByTimeAsync(BOOTSTRAP_RESOURCE_TIMEOUT_MS - 1);

        expect(store.getState().bootstrap.resources.config.status).toBe("ready");
        expect(store.getState().bootstrap.resources.webhooks.status).toBe("loading");
        expect(selectBootstrapPhase(store.getState())).toBe("loading");

        await vi.advanceTimersByTimeAsync(1);
        await bootstrap;

        expect(store.getState().bootstrap.resources.webhooks).toMatchObject({
            status: "retryable-error",
            error: "Could not load registered webhooks.",
            diagnostics: ["startup.webhooks.timed_out"]
        });
        expect(selectBootstrapPhase(store.getState())).toBe("degraded");
    });

    it("times out a hung config read and ignores its result after a successful retry", async () => {
        vi.useFakeTimers();
        const lateConfig = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot
            .mockReturnValueOnce(lateConfig.promise)
            .mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { socketPort: 5678 }));
        const store = makeStore();

        const firstAttempt = store.dispatch(bootstrapApplication());
        await vi.advanceTimersByTimeAsync(BOOTSTRAP_RESOURCE_TIMEOUT_MS);
        await firstAttempt;

        expect(selectBootstrapPhase(store.getState())).toBe("error");
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "retryable-error",
            diagnostics: ["startup.config.timed_out"]
        });

        await store.dispatch(bootstrapApplication(["config"]));
        expect(store.getState().config.socket_port).toBe(5678);
        expect(selectBootstrapPhase(store.getState())).toBe("ready");

        // The late answer's later revision is on purpose: the revision check alone would accept it,
        // so only the timed-out read's cancellation keeps it out.
        lateConfig.resolve(versionedSnapshot(GEN_A, 3, { socketPort: 9999 }));
        await Promise.resolve();
        await Promise.resolve();

        expect(store.getState().config.socket_port).toBe(5678);
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
    });

    it("keeps the dashboard usable when a non-critical resource fails and exposes a retry diagnostic", async () => {
        mockListWebhooks.mockRejectedValueOnce(new Error("secret webhook detail"));
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("degraded");
        expect(selectProblemBootstrapResources(store.getState())).toEqual(["webhooks"]);
        expect(store.getState().bootstrap.resources.webhooks).toMatchObject({
            status: "retryable-error",
            diagnostics: ["startup.webhooks.load_failed"]
        });
        expect(store.getState().bootstrap.resources.webhooks.error).not.toContain("secret webhook detail");

        await store.dispatch(bootstrapApplication(["webhooks"]));

        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(mockListWebhooks).toHaveBeenCalledTimes(2);
    });

    it("quarantines unknown config fields and reports the otherwise usable snapshot as degraded", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(withUnknownField(startupSnapshot()));
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(selectBootstrapPhase(store.getState())).toBe("degraded");
        expect("removed_plugin_setting" in store.getState().config).toBe(false);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            diagnostics: ["Ignored 1 unsupported saved configuration field"]
        });
    });

    it("retains the last validated config when a degraded-state retry fails", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(withUnknownField(startupSnapshot()));
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("temporary failure"));

        await store.dispatch(bootstrapApplication(["config"]));

        expect(selectBootstrapPhase(store.getState())).toBe("degraded");
        expect(store.getState().config.tutorial_is_done).toBe(true);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            retrying: false,
            error: expect.stringContaining("Could not load")
        });
    });

    it("does not let a config retry overwrite a newer pending dashboard edit", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(withUnknownField(startupSnapshot()));
        const store = makeStore();
        await store.dispatch(bootstrapApplication());

        const retrySnapshot = deferred<ConfigSnapshotResult>();
        const pendingWrite = deferred<Partial<ConfigValueMap>>();
        mockGetConfigSnapshot.mockReturnValueOnce(retrySnapshot.promise);
        mockUpdateConfig.mockReturnValueOnce(pendingWrite.promise);

        const retry = store.dispatch(bootstrapApplication(["config"]));
        store.dispatch(setConfig({ name: "socket_port", value: 7777 }));
        await vi.waitFor(() => {
            expect(mockUpdateConfig).toHaveBeenCalledWith({ socket_port: 7777 });
        });
        expect(store.getState().configMutations.socket_port?.status).toBe("pending");

        retrySnapshot.resolve(versionedSnapshot(GEN_A, 2, { socketPort: 2222 }));
        await retry;

        expect(store.getState().config.socket_port).toBe(7777);
        expect(store.getState().bootstrap.resources.config.status).toBe("ready");

        // Once the write is confirmed, the dashboard rereads the versioned snapshot, which now
        // holds the saved value.
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 3, { socketPort: 7777 }));
        pendingWrite.resolve({ ...validConfigSnapshot(), socket_port: 7777 });
        await vi.waitFor(() => {
            expect(store.getState().configMutations.socket_port?.status).toBe("confirmed");
        });
        await vi.waitFor(() => {
            expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
        });
        expect(store.getState().config.socket_port).toBe(7777);
    });

    it("stores live permissions and requirements outside persisted config", async () => {
        mockCheckPermissions.mockResolvedValueOnce([{ name: "Full Disk Access", pass: true }]);
        mockGetPrivateApiRequirements.mockResolvedValueOnce([
            { name: "Helper", pass: false, solution: "Install helper" }
        ]);
        const store = makeStore();

        await store.dispatch(bootstrapApplication());

        expect(store.getState().runtimeStatus.permissions).toEqual([{ name: "Full Disk Access", pass: true }]);
        expect(store.getState().runtimeStatus.privateApiRequirements).toEqual([
            { name: "Helper", pass: false, solution: "Install helper" }
        ]);
        expect("permissions" in store.getState().config).toBe(false);
        expect("private_api_requirements" in store.getState().config).toBe(false);
    });
});

describe("versioned config authority (the path production uses)", () => {
    // How authority moves after startup. Here startup reads revision 4.
    beforeEach(() => {
        mockGetConfigSnapshot.mockResolvedValue(versionedSnapshot(GEN_A, 4, { socketPort: 2468 }));
    });

    const bootstrapVersioned = async () => {
        const store = makeStore();
        await store.dispatch(bootstrapApplication());
        return store;
    };

    it("loads startup config from the versioned snapshot without the legacy reads", async () => {
        const store = await bootstrapVersioned();

        expect(store.getState().bootstrap.configAuthorityMode).toBe("versioned");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 4 });
        expect(mockAdminGetConfig).not.toHaveBeenCalled();
        expect(selectBootstrapPhase(store.getState())).toBe("ready");
        expect(store.getState().config.socket_port).toBe(2468);
    });

    it("applies a newer same-generation event and ignores equal and older revisions", async () => {
        const store = await bootstrapVersioned();
        const startingConfigRevision = store.getState().bootstrap.configRevision ?? 0;

        store.dispatch(
            acceptLiveVersionedConfigSnapshot(
                versionedSnapshot(GEN_A, 5, { serverAddress: "https://new.example.test" })
            )
        );

        expect(store.getState().config.server_address).toBe("https://new.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 5 });
        expect(store.getState().bootstrap.configRevision).toBe(startingConfigRevision + 1);

        store.dispatch(
            acceptLiveVersionedConfigSnapshot(
                versionedSnapshot(GEN_A, 5, { serverAddress: "https://equal.example.test" })
            )
        );
        store.dispatch(
            acceptLiveVersionedConfigSnapshot(
                versionedSnapshot(GEN_A, 3, { serverAddress: "https://older.example.test" })
            )
        );

        expect(store.getState().config.server_address).toBe("https://new.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 5 });
        expect(store.getState().bootstrap.configRevision).toBe(startingConfigRevision + 1);
    });

    it("rereads a new daemon generation before showing its values", async () => {
        const store = await bootstrapVersioned();
        const reread = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(reread.promise);

        // Revision numbers restart when the daemon restarts, so an event from another generation
        // is never compared with the current revision. It only asks for a fresh read.
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_B, 2, { socketPort: 3579 })));

        expect(store.getState().config.socket_port).toBe(2468);
        expect(store.getState().bootstrap).toMatchObject({
            configAuthority: { generation: GEN_A, revision: 4 },
            configAuthorityRereadInFlight: true,
            configAuthorityRereadTargetGeneration: GEN_B,
            configAuthorityRereadTargetRevision: 2
        });

        reread.resolve(versionedSnapshot(GEN_B, 2, { socketPort: 3579 }));
        await vi.waitFor(() => {
            expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
        });

        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_B, revision: 2 });
        expect(store.getState().config.socket_port).toBe(3579);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(2);
    });

    it("never lets a legacy-mode snapshot replace versioned authority", async () => {
        const store = await bootstrapVersioned();
        const startingConfigRevision = store.getState().bootstrap.configRevision;

        // A legacy-mode snapshot sent straight to the reducer and the persistence listener.
        store.dispatch(
            serverConfigSnapshotReceived({
                mode: "legacy",
                items: [{ name: "socket_port", value: 4321, saveToDb: false }],
                advanceRevision: true,
                diagnostics: []
            })
        );

        expect(store.getState().bootstrap.configAuthorityMode).toBe("versioned");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 4 });
        expect(store.getState().bootstrap.configRevision).toBe(startingConfigRevision);
        expect(store.getState().config.socket_port).toBe(2468);
    });

    it("reports a versioned event whose config is not an object and keeps the current authority", async () => {
        const store = await bootstrapVersioned();

        store.dispatch(
            acceptLiveVersionedConfigSnapshot({
                authority: { generation: GEN_A, revision: 5 },
                config: "not an object"
            } as never)
        );

        expect(store.getState().bootstrap.resources.config.diagnostics).toContain(
            "startup.config.invalid_versioned_update_ignored"
        );
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 4 });
        expect(store.getState().config.socket_port).toBe(2468);
    });

    it("ignores a snapshot dispatched straight to the reducer with an equal revision", async () => {
        const store = await bootstrapVersioned();
        const before = store.getState();

        store.dispatch(
            serverConfigSnapshotReceived({
                mode: "versioned",
                authority: { generation: GEN_A, revision: 4 },
                items: [{ name: "socket_port", value: 9999, saveToDb: false }],
                advanceRevision: true,
                allowGenerationChange: false,
                diagnostics: []
            })
        );

        expect(store.getState().config).toEqual(before.config);
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 4 });
        expect(store.getState().bootstrap.configRevision).toBe(before.bootstrap.configRevision);
    });
});
