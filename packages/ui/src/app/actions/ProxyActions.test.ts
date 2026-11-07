import { configureStore } from "@reduxjs/toolkit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetConfigSnapshot } = vi.hoisted(() => ({ mockGetConfigSnapshot: vi.fn() }));

vi.mock("lib/adminContractClient", () => ({
    adminContractClient: { getConfigSnapshot: mockGetConfigSnapshot }
}));
vi.mock("../utils/IpcUtils", () => ({
    updateConfig: vi.fn(),
    activateLan: vi.fn(),
    activateZrokProfile: vi.fn()
}));

import { SANITIZED_CONFIG_FIXTURE, type ConfigSnapshotResult } from "@bluebubbles/admin-contract";
import { updateConfig } from "../utils/IpcUtils";
import BootstrapReducer, {
    acceptLiveVersionedConfigSnapshot,
    initialBootstrapState,
    type BootstrapState
} from "../bootstrap";
import { createConfigPersistenceListener } from "../configPersistence";
import ConfigReducer from "../slices/ConfigSlice";
import ConfigMutationReducer from "../slices/ConfigMutationSlice";
import { selectDynamicDnsProxy } from "./ProxyActions";

const mockUpdateConfig = vi.mocked(updateConfig);

const CONFIRMATION_ERROR = "The server did not confirm the requested connection mode";
const ADDRESS = "https://dyn.example.test";

// One daemon boot ("generation"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";

// What the daemon's GET /api/v1/config/snapshot and its live config-snapshot event carry.
const versionedSnapshot = (
    generation: string,
    revision: number,
    overrides: Partial<ConfigSnapshotResult["config"]> = {}
): ConfigSnapshotResult => ({
    authority: { generation, revision },
    config: { ...SANITIZED_CONFIG_FIXTURE, ...overrides }
});

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(onResolve => {
        resolve = onResolve;
    });
    return { promise, resolve };
};

// A real store with the slices these actions read.
const makeStore = (bootstrap: BootstrapState = initialBootstrapState) => {
    const configPersistence = createConfigPersistenceListener();
    return configureStore({
        reducer: {
            bootstrap: BootstrapReducer,
            config: ConfigReducer,
            configMutations: ConfigMutationReducer
        },
        preloadedState: { bootstrap },
        middleware: getDefaultMiddleware => getDefaultMiddleware().prepend(configPersistence.middleware)
    });
};

// Like a running dashboard: it shows revision 1 of generation A, with `overrides` applied to it.
const versionedStore = (overrides: Partial<ConfigSnapshotResult["config"]> = {}) => {
    const store = makeStore();
    store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 1, overrides)));
    return store;
};

// The action is typed for the full app store; this smaller store has every slice it uses.
const selectDynamicDns = (store: ReturnType<typeof makeStore>) =>
    selectDynamicDnsProxy(ADDRESS)(store.dispatch as never, store.getState as never, undefined);

beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateConfig.mockResolvedValue(undefined);
    mockGetConfigSnapshot.mockRejectedValue(new Error("config snapshot unavailable"));
});

describe("selectDynamicDnsProxy reads the config back", () => {
    it("resolves when a live event already showed the new mode, even if the read fails", async () => {
        const store = versionedStore();
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);

        const selection = selectDynamicDns(store);
        store.dispatch(
            acceptLiveVersionedConfigSnapshot(
                versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
            )
        );
        post.resolve();

        await expect(selection).resolves.toBeUndefined();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            proxyService: "Dynamic DNS",
            serverAddress: ADDRESS
        });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("resolves after the read shows the new mode and address", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
        );

        await expect(selectDynamicDns(store)).resolves.toBeUndefined();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config).toMatchObject({ proxyService: "Dynamic DNS", serverAddress: ADDRESS });
    });

    it("reads back even when the mode was already shown before the save", async () => {
        const store = versionedStore({ proxyService: "Dynamic DNS", serverAddress: ADDRESS });
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
        );

        await expect(selectDynamicDns(store)).resolves.toBeUndefined();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
    });

    it("rejects when the read shows a different mode", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "lan-url", serverAddress: "http://192.168.1.2:1234" })
        );

        await expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
    });

    it("rejects when the read fails and nothing showed the new mode", async () => {
        const store = versionedStore();

        await expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("rejects without reading back when the save itself fails", async () => {
        const store = versionedStore();
        const failure = new Error("administrator action cancelled");
        mockUpdateConfig.mockRejectedValueOnce(failure);

        await expect(selectDynamicDns(store)).rejects.toBe(failure);
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
    });

    it("rejects when the read does not answer within 15 s", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

            const outcome = vi.fn();
            void selectDynamicDns(store).then(
                () => outcome("resolved"),
                (error: Error) => outcome("rejected", error.message)
            );
            await vi.advanceTimersByTimeAsync(14_999);
            expect(outcome).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toHaveBeenCalledExactlyOnceWith("rejected", CONFIRMATION_ERROR);
        } finally {
            vi.useRealTimers();
        }
    });

    it("resolves when a live event shows the new mode while its read never answers", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

            const outcome = vi.fn();
            void selectDynamicDns(store).then(
                () => outcome("resolved"),
                (error: Error) => outcome("rejected", error.message)
            );
            await vi.advanceTimersByTimeAsync(5_000);
            store.dispatch(
                acceptLiveVersionedConfigSnapshot(
                    versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
                )
            );
            await vi.advanceTimersByTimeAsync(9_999);
            expect(outcome).not.toHaveBeenCalled();

            // 15 s after the read began the selection stops waiting and finds the change shown.
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toHaveBeenCalledExactlyOnceWith("resolved");
        } finally {
            vi.useRealTimers();
        }
    });
});
