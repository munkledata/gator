import { configureStore } from "@reduxjs/toolkit";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetConfigSnapshot } = vi.hoisted(() => ({ mockGetConfigSnapshot: vi.fn() }));

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: { getConfigSnapshot: mockGetConfigSnapshot }
}));
vi.mock("../utils/IpcUtils", () => ({ updateConfig: vi.fn() }));

import { SANITIZED_CONFIG_FIXTURE, type ConfigSnapshotResult } from "@bluebubbles/admin-contract";
import { apiClient, invoke } from "lib/apiClient";
import { updateConfig } from "../utils/IpcUtils";
import BootstrapReducer, { acceptLiveVersionedConfigSnapshot } from "../bootstrap";
import { createConfigPersistenceListener } from "../configPersistence";
import ConfigReducer from "../slices/ConfigSlice";
import ConfigMutationReducer from "../slices/ConfigMutationSlice";
import { toggleTutorialCompleted, resetApp } from "./GeneralActions";

const mockInvoke = vi.mocked(invoke);
const requestMock = vi.mocked(apiClient.request);
const updateConfigMock = vi.mocked(updateConfig);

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

const CONFIRMATION_ERROR = "The server did not confirm the requested setup state";

// A real store with the slices this action reads. It shows revision 1 of generation A, where setup
// is still "required" unless `overrides` says otherwise, like a running dashboard.
const versionedStore = (overrides: Partial<ConfigSnapshotResult["config"]> = {}) => {
    const configPersistence = createConfigPersistenceListener();
    const store = configureStore({
        reducer: {
            bootstrap: BootstrapReducer,
            config: ConfigReducer,
            configMutations: ConfigMutationReducer
        },
        middleware: getDefaultMiddleware => getDefaultMiddleware().prepend(configPersistence.middleware)
    });
    store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 1, overrides)));
    return store;
};

// The action is typed for the full app store; this smaller store has every slice it uses.
const runVersionedToggle = (toggle: boolean, store: ReturnType<typeof versionedStore>) =>
    toggleTutorialCompleted(toggle)(store.dispatch as never, store.getState as never, undefined);

beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue({ success: true });
    requestMock.mockResolvedValue(undefined);
    updateConfigMock.mockResolvedValue(undefined);
    mockGetConfigSnapshot.mockRejectedValue(new Error("config snapshot unavailable"));
});

describe("GeneralActions", () => {
    it("toggleTutorialCompleted saves the setup state and confirms it from the config read back", async () => {
        const store = versionedStore();

        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));
        await runVersionedToggle(true, store);
        expect(updateConfigMock).toHaveBeenCalledWith({ setupState: "complete" });
        expect(store.getState().config.setupState).toBe("complete");

        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 3, { setupState: "required" }));
        await runVersionedToggle(false, store);
        expect(updateConfigMock).toHaveBeenLastCalledWith({ setupState: "required" });
        expect(store.getState().config.setupState).toBe("required");
        expect(requestMock).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it("rejects without reading back when the save itself fails", async () => {
        const store = versionedStore();
        updateConfigMock.mockRejectedValueOnce(new Error("administrator action cancelled"));

        await expect(runVersionedToggle(true, store)).rejects.toThrow(CONFIRMATION_ERROR);
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
        expect(store.getState().config.setupState).toBe("required");
    });

    it("resetApp invokes reset-app", async () => {
        await resetApp();
        expect(mockInvoke).toHaveBeenCalledWith("reset-app");
    });
});

describe("toggleTutorialCompleted reads the config back", () => {
    it("confirms from a live event that arrived before the POST answer, even if the read fails", async () => {
        const store = versionedStore();
        const post = deferred<void>();
        updateConfigMock.mockReturnValueOnce(post.promise);

        const toggle = runVersionedToggle(true, store);
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { setupState: "complete" })));
        post.resolve();

        await expect(toggle).resolves.toBeUndefined();
        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ setupState: "complete" });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("confirms with one read when no live event arrives", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(runVersionedToggle(true, store)).resolves.toBeUndefined();

        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ setupState: "complete" });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config.setupState).toBe("complete");
    });

    it("reads back even when setup already showed the requested state", async () => {
        const store = versionedStore({ setupState: "complete" });
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(runVersionedToggle(true, store)).resolves.toBeUndefined();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
    });

    it("rejects when the read still shows setup as required", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "required" }));

        await expect(runVersionedToggle(true, store)).rejects.toThrow(CONFIRMATION_ERROR);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config.setupState).toBe("required");
    });

    it("stops waiting for a read that never answers after 15 s", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

            const outcome = vi.fn();
            void runVersionedToggle(true, store).then(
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

    it("confirms when a live event shows the save while its read never answers", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

            const outcome = vi.fn();
            void runVersionedToggle(true, store).then(
                () => outcome("resolved"),
                (error: Error) => outcome("rejected", error.message)
            );
            await vi.advanceTimersByTimeAsync(5_000);
            store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { setupState: "complete" })));
            await vi.advanceTimersByTimeAsync(9_999);
            expect(outcome).not.toHaveBeenCalled();

            // 15 s after the read began it stops waiting and finds the change shown.
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toHaveBeenCalledExactlyOnceWith("resolved");
        } finally {
            vi.useRealTimers();
        }
    });

    it("confirms with no stale warning when a newer event overtakes the read", async () => {
        const store = versionedStore();
        const read = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(read.promise);

        const toggle = runVersionedToggle(true, store);
        await vi.waitFor(() => expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1));
        // This save is revision 2 and its own event has not arrived. While the read is out, a later
        // change (revision 3) is announced; then the read answers with revision 2.
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 3, { setupState: "complete" })));
        read.resolve(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(toggle).resolves.toBeUndefined();
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
        expect(store.getState().config.setupState).toBe("complete");
        expect(store.getState().bootstrap.resources.config).toMatchObject({ status: "ready", diagnostics: [] });
    });
});
