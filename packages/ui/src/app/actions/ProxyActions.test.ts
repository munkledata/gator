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
    BOOTSTRAP_RESOURCE_TIMEOUT_MS,
    initialBootstrapState,
    type BootstrapState
} from "../bootstrap";
import { configAuthorityRereadRequested, createConfigPersistenceListener } from "../configPersistence";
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

// Versioned mode like a shipped dashboard: revision 1 of generation A is the accepted config,
// with `overrides` applied to it.
const versionedStore = (overrides: Partial<ConfigSnapshotResult["config"]> = {}) => {
    const store = makeStore();
    store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 1, overrides)));
    return store;
};

// The action is typed for the full app store; this smaller store has every slice it uses.
const selectDynamicDns = (store: ReturnType<typeof makeStore>) =>
    selectDynamicDnsProxy(ADDRESS)(store.dispatch as never, store.getState as never, undefined);

// The POST answer when the daemon saved the Dynamic DNS choice.
const savedDynamicDns = () => ({ proxy_service: "Dynamic DNS", server_address: ADDRESS });

beforeEach(() => {
    vi.clearAllMocks();
});

describe("selectDynamicDnsProxy in versioned mode (the path production uses)", () => {
    it("resolves without a reread when a live event already showed the new mode", async () => {
        const store = versionedStore();
        const post = deferred<Awaited<ReturnType<typeof updateConfig>>>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);

        const selection = selectDynamicDns(store);
        store.dispatch(
            acceptLiveVersionedConfigSnapshot(
                versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
            )
        );
        post.resolve(savedDynamicDns());

        await expect(selection).resolves.toBeUndefined();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            proxy_service: "Dynamic DNS",
            server_address: ADDRESS
        });
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
    });

    it("resolves after the commit reread shows the new mode and address", async () => {
        const store = versionedStore();
        mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
        );

        await expect(selectDynamicDns(store)).resolves.toBeUndefined();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config).toMatchObject({ proxy_service: "Dynamic DNS", server_address: ADDRESS });
    });

    it("rereads when the mode was already shown before the save: only a newer revision confirms", async () => {
        // Revision 1 already shows this mode and address, but it is from before this save.
        const store = versionedStore({ proxyService: "Dynamic DNS", serverAddress: ADDRESS });
        mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
        );

        await expect(selectDynamicDns(store)).resolves.toBeUndefined();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
    });

    it("rejects when the commit reread shows a different mode", async () => {
        const store = versionedStore();
        mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "lan-url", serverAddress: "http://192.168.1.2:1234" })
        );

        await expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
    });

    it("rejects when the commit reread fails", async () => {
        const store = versionedStore();
        mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("snapshot read failed"));

        await expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
    });

    it("rejects when the commit reread does not answer before the deadline", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

            const outcome = expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
            await vi.advanceTimersByTimeAsync(BOOTSTRAP_RESOURCE_TIMEOUT_MS);
            await outcome;
        } finally {
            vi.useRealTimers();
        }
    });

    it("stops waiting 15 s after its own reread request, even when it joined a reread still running", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
            // Another reread is already running when the selection asks for one, and no read ever answers.
            mockGetConfigSnapshot
                .mockReturnValueOnce(new Promise(() => undefined))
                .mockReturnValueOnce(new Promise(() => undefined));
            store.dispatch(configAuthorityRereadRequested({ reason: "commit" }));
            await vi.advanceTimersByTimeAsync(5_000);

            const outcome = vi.fn();
            void selectDynamicDns(store).then(
                () => outcome("resolved"),
                (error: Error) => outcome("rejected", error.message)
            );
            // At 15 s the first read gives up and the shared reread starts its second read, which
            // would give up only at 30 s. The selection must not wait for that.
            await vi.advanceTimersByTimeAsync(14_999);
            expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(2);
            expect(outcome).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toHaveBeenCalledExactlyOnceWith("rejected", CONFIRMATION_ERROR);
        } finally {
            vi.useRealTimers();
        }
    });

    it("resolves when a live event shows the new mode while its reread wait runs out", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockUpdateConfig.mockResolvedValueOnce(savedDynamicDns());
            // Another reread is already running when the selection asks for one, and no read ever answers.
            mockGetConfigSnapshot
                .mockReturnValueOnce(new Promise(() => undefined))
                .mockReturnValueOnce(new Promise(() => undefined));
            store.dispatch(configAuthorityRereadRequested({ reason: "commit" }));
            await vi.advanceTimersByTimeAsync(5_000);

            const outcome = vi.fn();
            void selectDynamicDns(store).then(
                () => outcome("resolved"),
                (error: Error) => outcome("rejected", error.message)
            );
            await vi.advanceTimersByTimeAsync(5_000);
            // The selection's own event arrives while the reread is still stuck.
            store.dispatch(
                acceptLiveVersionedConfigSnapshot(
                    versionedSnapshot(GEN_A, 2, { proxyService: "Dynamic DNS", serverAddress: ADDRESS })
                )
            );
            await vi.advanceTimersByTimeAsync(9_999);
            expect(outcome).not.toHaveBeenCalled();

            // 15 s after its reread request the selection stops waiting and finds the change shown.
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toHaveBeenCalledExactlyOnceWith("resolved");
        } finally {
            vi.useRealTimers();
        }
    });

    it("rejects before saving anything when versioned mode has no authority yet", async () => {
        const store = makeStore({ ...initialBootstrapState, configAuthorityMode: "versioned" });

        await expect(selectDynamicDns(store)).rejects.toThrow(CONFIRMATION_ERROR);
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });
});
