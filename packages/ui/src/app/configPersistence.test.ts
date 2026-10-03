import { configureStore } from "@reduxjs/toolkit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetConfigSnapshot, mockAdminGetConfig } = vi.hoisted(() => ({
    mockGetConfigSnapshot: vi.fn(),
    mockAdminGetConfig: vi.fn()
}));

vi.mock("lib/apiClient", () => ({ invoke: vi.fn() }));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        getConfigSnapshot: mockGetConfigSnapshot,
        getConfig: mockAdminGetConfig
    }
}));
vi.mock("./utils/IpcUtils", () => ({ updateConfig: vi.fn() }));

import { updateConfig } from "./utils/IpcUtils";
import {
    createConfigPersistenceListener,
    serverConfigSnapshotReceived
} from "./configPersistence";
import ConfigReducer, {
    setConfig,
    setConfigBulk,
    type ConfigState
} from "./slices/ConfigSlice";
import ConfigMutationReducer from "./slices/ConfigMutationSlice";
import BootstrapReducer from "./bootstrap";

const mockUpdateConfig = vi.mocked(updateConfig);

const resolveUncheckedUpdateConfigOnce = (value: unknown): void => {
    mockUpdateConfig.mockResolvedValueOnce(
        value as Awaited<ReturnType<typeof updateConfig>>
    );
};

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

function testStore(preloadedConfig: ConfigState = {}) {
    const listener = createConfigPersistenceListener();
    return configureStore({
        reducer: {
            bootstrap: BootstrapReducer,
            config: ConfigReducer,
            configMutations: ConfigMutationReducer
        },
        preloadedState: { config: preloadedConfig },
        middleware: getDefaultMiddleware => getDefaultMiddleware().prepend(listener.middleware)
    });
}

async function flushEffects(): Promise<void> {
    for (let turn = 0; turn < 4; turn += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfigSnapshot.mockRejectedValue(new Error("config authority unavailable"));
    mockAdminGetConfig.mockRejectedValue(new Error("legacy config authority unavailable"));
});

describe("config persistence listener", () => {
    it.each(["resolve", "reject"] as const)("keeps a timed-out write visible and ordered until its late %s", async settlement => {
        vi.useFakeTimers();
        try {
            const first = deferred<Record<string, unknown>>();
            const second = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            const store = testStore({ server_address: "original" });
            store.dispatch(setConfig({ name: "server_address", value: "older" }));
            await vi.advanceTimersByTimeAsync(0);
            store.dispatch(setConfig({ name: "server_address", value: "newer" }));
            await vi.advanceTimersByTimeAsync(15_000);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
            expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
            expect(store.getState().config.server_address).toBe("newer");
            if (settlement === "resolve") first.resolve({ server_address: "older" });
            else first.reject(new Error("late transport rejection"));
            await vi.advanceTimersByTimeAsync(0);
            expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
            second.resolve({ server_address: "newer" });
            await vi.advanceTimersByTimeAsync(0);
            expect(store.getState().config.server_address).toBe("newer");
            expect(store.getState().configMutations.server_address?.status).toBe("confirmed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps reducers pure and sends one batched daemon patch", async () => {
        mockUpdateConfig.mockResolvedValue({ socket_port: 4321, server_address: "https://example.test" });
        const store = testStore();

        store.dispatch(setConfigBulk([
            { name: "socket_port", value: 4321 },
            { name: "auto_caffeinate", value: true, saveToDb: false },
            { name: "server_address", value: "https://example.test" }
        ]));
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            socket_port: 4321,
            server_address: "https://example.test"
        });
        expect(store.getState().config).toEqual({
            socket_port: 4321,
            auto_caffeinate: true,
            server_address: "https://example.test"
        });
        expect(store.getState().configMutations.socket_port?.status).toBe("confirmed");
    });

    it("rolls back an existing value and removes a newly introduced key after rejection", async () => {
        mockUpdateConfig.mockRejectedValue(new Error("native confirmation cancelled"));
        const store = testStore({ server_address: "before" });

        store.dispatch(setConfigBulk([
            { name: "server_address", value: "optimistic" },
            { name: "auto_caffeinate", value: true }
        ]));
        expect(store.getState().config).toEqual({ server_address: "optimistic", auto_caffeinate: true });
        expect(store.getState().configMutations.server_address?.status).toBe("pending");
        await flushEffects();

        expect(store.getState().config).toEqual({ server_address: "before" });
        expect(store.getState().configMutations.server_address).toEqual({
            status: "failed",
            error: "The setting could not be confirmed. The previous confirmed value is shown."
        });
    });

    it("does not let an older failed request overwrite a newer confirmed choice", async () => {
        const first = deferred<Record<string, unknown>>();
        const second = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const store = testStore({ proxy_service: "initial" });

        store.dispatch(setConfig({ name: "proxy_service", value: "older" }));
        store.dispatch(setConfig({ name: "proxy_service", value: "newer" }));
        first.reject(new Error("older request failed"));
        second.resolve({ proxy_service: "newer" });
        await flushEffects();

        expect(store.getState().config.proxy_service).toBe("newer");
        expect(store.getState().configMutations.proxy_service?.status).toBe("confirmed");
    });

    it("rolls two failed writes back to the last authoritative value, not an optimistic intermediate", async () => {
        mockUpdateConfig.mockRejectedValue(new Error("write rejected"));
        const store = testStore({ proxy_service: "confirmed" });

        store.dispatch(setConfig({ name: "proxy_service", value: "older-optimistic" }));
        store.dispatch(setConfig({ name: "proxy_service", value: "newer-optimistic" }));
        await flushEffects();
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
        expect(store.getState().config.proxy_service).toBe("confirmed");
    });

    it("uses an older confirmed write as the rollback point for a newer rejected write", async () => {
        mockUpdateConfig
            .mockResolvedValueOnce({ proxy_service: "older-confirmed" })
            .mockRejectedValueOnce(new Error("newer write rejected"));
        const store = testStore({ proxy_service: "initial" });

        store.dispatch(setConfig({ name: "proxy_service", value: "older-confirmed" }));
        store.dispatch(setConfig({ name: "proxy_service", value: "newer-optimistic" }));
        await flushEffects();
        await flushEffects();

        expect(store.getState().config.proxy_service).toBe("older-confirmed");
    });

    it("applies a server-normalized value only to the still-current request", async () => {
        mockUpdateConfig.mockResolvedValue({ server_address: "https://normalized.example" });
        const store = testStore({ server_address: "https://initial.example" });

        store.dispatch(setConfig({ name: "server_address", value: "https://NORMALIZED.example" }));
        await flushEffects();

        expect(store.getState().config.server_address).toBe("https://normalized.example");
    });

    it("refreshes unrequested fields from the daemon's complete authoritative response", async () => {
        mockUpdateConfig.mockResolvedValue({
            socket_port: 4321,
            server_address: "https://server-authoritative.example"
        });
        const store = testStore({
            socket_port: 1234,
            server_address: "https://stale-renderer.example"
        });

        store.dispatch(setConfig({ name: "socket_port", value: 4321 }));
        await flushEffects();

        expect(store.getState().config).toEqual({
            socket_port: 4321,
            server_address: "https://server-authoritative.example"
        });
    });

    it("confirms an unrelated write and records normalized authoritative fields", async () => {
        mockUpdateConfig.mockResolvedValue({
            server_address: "https://confirmed.example",
            auto_start_method: "login-item",
            tunnel_provider: "none",
            proxy_service: ""
        });
        const store = testStore({
            server_address: "https://before.example",
            auto_start_method: "unset",
            tunnel_provider: "lan",
            proxy_service: "Zrok"
        });

        store.dispatch(setConfig({ name: "server_address", value: "https://confirmed.example" }));
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            server_address: "https://confirmed.example"
        });
        expect(store.getState().config).toEqual({
            server_address: "https://confirmed.example",
            auto_start_method: "login-item",
            tunnel_provider: "none",
            proxy_service: ""
        });
        expect(store.getState().configMutations.server_address?.status).toBe("confirmed");
    });

    it("applies a live server snapshot without writing it back to the daemon", async () => {
        const store = testStore({ server_address: "https://stale.example" });

        store.dispatch(serverConfigSnapshotReceived({
            mode: "legacy",
            items: [{ name: "server_address", value: "https://live.example", saveToDb: false }],
            advanceRevision: true
        }));
        await flushEffects();

        expect(store.getState().config.server_address).toBe("https://live.example");
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("keeps a newer optimistic value visible when an older live snapshot arrives", async () => {
        const write = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(write.promise);
        const store = testStore({ proxy_service: "confirmed" });

        store.dispatch(setConfig({ name: "proxy_service", value: "newer-optimistic" }));
        store.dispatch(serverConfigSnapshotReceived({
            mode: "legacy",
            items: [{ name: "proxy_service", value: "older-live-snapshot", saveToDb: false }],
            advanceRevision: true
        }));

        expect(store.getState().config.proxy_service).toBe("newer-optimistic");
        expect(store.getState().configMutations.proxy_service?.status).toBe("pending");

        write.resolve({ proxy_service: "newer-optimistic" });
        await flushEffects();

        expect(store.getState().config.proxy_service).toBe("newer-optimistic");
        expect(store.getState().configMutations.proxy_service?.status).toBe("confirmed");
    });

    it("rolls a rejected pending write back to the latest live server snapshot", async () => {
        const write = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(write.promise);
        const store = testStore({ proxy_service: "initial" });

        store.dispatch(setConfig({ name: "proxy_service", value: "newer-optimistic" }));
        store.dispatch(serverConfigSnapshotReceived({
            mode: "legacy",
            items: [{ name: "proxy_service", value: "latest-server-truth", saveToDb: false }],
            advanceRevision: true
        }));
        write.reject(new Error("write rejected"));
        await flushEffects();

        expect(store.getState().config.proxy_service).toBe("latest-server-truth");
        expect(store.getState().configMutations.proxy_service?.status).toBe("failed");
    });

    it("rolls back when a confirmation violates the reviewed response contract", async () => {
        // Preserve hostile-response coverage without widening the production config result type.
        resolveUncheckedUpdateConfigOnce({ unexpected_server_field: true });
        const store = testStore({ server_address: "before" });

        store.dispatch(setConfig({ name: "server_address", value: "optimistic" }));
        await flushEffects();

        expect(store.getState().config.server_address).toBe("before");
        expect(store.getState().configMutations.server_address?.status).toBe("failed");
    });

    it("rolls back when a non-secret requested field is absent from confirmation", async () => {
        mockUpdateConfig.mockResolvedValue({ socket_port: 1234 });
        const store = testStore({ server_address: "before" });

        store.dispatch(setConfig({ name: "server_address", value: "optimistic" }));
        await flushEffects();

        expect(store.getState().config.server_address).toBe("before");
        expect(store.getState().configMutations.server_address?.status).toBe("failed");
    });

    it("ignores malformed bulk action members before the persistence listener", async () => {
        mockUpdateConfig.mockResolvedValue({ server_address: "https://safe.example" });
        const store = testStore();

        expect(() => store.dispatch({
            type: setConfigBulk.type,
            payload: [
                null,
                { name: "removed_plugin_setting", value: true },
                { name: "socket_port", value: "not-a-number" },
                { name: "server_address", value: "https://safe.example" }
            ]
        } as never)).not.toThrow();
        expect(() => store.dispatch({ type: setConfigBulk.type, payload: null } as never)).not.toThrow();
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            server_address: "https://safe.example"
        });
        expect(store.getState().config.server_address).toBe("https://safe.example");
    });

    it("drops stale runtime identity actions before Redux state or transport", async () => {
        const store = testStore();
        const staleItems = [
            { name: "computerId", value: "canonical-computer" },
            { name: "computer_id", value: "alias-computer" },
            { name: "detectedImessage", value: "canonical-account" },
            { name: "detected_imessage", value: "alias-account" }
        ];

        for (const item of staleItems) {
            store.dispatch({ type: setConfig.type, payload: item } as never);
        }
        store.dispatch({ type: setConfigBulk.type, payload: staleItems } as never);
        store.dispatch(serverConfigSnapshotReceived({
            mode: "legacy",
            items: staleItems as never,
            advanceRevision: true
        }));
        await flushEffects();

        expect(store.getState().config).toEqual({});
        expect(store.getState().configMutations).toEqual({});
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("drops stale retired Zrok actions before Redux state or transport", async () => {
        const store = testStore();
        const staleItems = [
            { name: "zrokReserveTunnel", value: true },
            { name: "zrok_reserve_tunnel", value: false },
            { name: "zrokReservedName", value: "canonical-reservation" },
            { name: "zrok_reserved_name", value: "alias-reservation" }
        ];

        for (const item of staleItems) {
            store.dispatch({ type: setConfig.type, payload: item } as never);
        }
        store.dispatch({ type: setConfigBulk.type, payload: staleItems } as never);
        store.dispatch(serverConfigSnapshotReceived({
            mode: "legacy",
            items: staleItems as never,
            advanceRevision: true
        }));
        await flushEffects();

        expect(store.getState().config).toEqual({});
        expect(store.getState().configMutations).toEqual({});
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it.each([
        "password",
        "cloudflare_ddns_api_token",
        "message_backup_smb_password"
    ] as const)("forgets write-only secret %s after a sanitized confirmation", async secretKey => {
        mockUpdateConfig.mockResolvedValue({});
        const store = testStore();

        store.dispatch(setConfig({ name: secretKey, value: "correct-horse-battery-staple" }));
        expect(store.getState().config[secretKey]).toBe("correct-horse-battery-staple");
        expect(store.getState().configMutations[secretKey]?.status).toBe("pending");
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            [secretKey]: "correct-horse-battery-staple"
        });
        expect(store.getState().config).not.toHaveProperty(secretKey);
        expect(store.getState().configMutations[secretKey]).toEqual({
            status: "confirmed",
            error: null
        });
    });
});
