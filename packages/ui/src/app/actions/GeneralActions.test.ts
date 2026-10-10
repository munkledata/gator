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

const legacyState = () => ({
    bootstrap: {
        configAuthorityMode: "legacy" as const,
        configLegacyCompatibilityConfirmed: true,
        configAuthorityRereadInFlight: false,
        configRevision: 0
    },
    config: { setup_state: "required" as "complete" | "required" }
});

const runToggle = (toggle: boolean, state: ReturnType<typeof legacyState>) =>
    toggleTutorialCompleted(toggle)(vi.fn() as never, () => state as never, undefined);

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

// A real store with the slices this action reads. It has accepted revision 1 of generation A,
// where setup is still "required", so it is in versioned mode like a shipped dashboard.
const versionedStore = () => {
    const configPersistence = createConfigPersistenceListener();
    const store = configureStore({
        reducer: {
            bootstrap: BootstrapReducer,
            config: ConfigReducer,
            configMutations: ConfigMutationReducer
        },
        middleware: getDefaultMiddleware => getDefaultMiddleware().prepend(configPersistence.middleware)
    });
    store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 1)));
    return store;
};

// The action is typed for the full app store; this smaller store has every slice it uses.
const runVersionedToggle = (toggle: boolean, store: ReturnType<typeof versionedStore>) =>
    toggleTutorialCompleted(toggle)(store.dispatch as never, store.getState as never, undefined);

beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue({ success: true });
    requestMock.mockResolvedValue(undefined);
    updateConfigMock.mockResolvedValue({ setup_state: "complete" });
});

describe("GeneralActions", () => {
    it("toggleTutorialCompleted writes the authoritative setup state", async () => {
        const state = legacyState();
        updateConfigMock.mockImplementation(async patch => {
            state.config.setup_state = patch.setup_state as "complete" | "required";
            state.bootstrap.configRevision += 1;
            return { setup_state: state.config.setup_state } as never;
        });

        await runToggle(true, state);
        expect(updateConfigMock).toHaveBeenCalledWith({ setup_state: "complete" });

        await runToggle(false, state);
        expect(updateConfigMock).toHaveBeenLastCalledWith({ setup_state: "required" });
        expect(requestMock).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", undefined],
        ["wrong", { setup_state: "required" }],
        ["malformed", { setup_state: 1 }]
    ])("rejects a %s successful response that does not confirm completion", async (_label, result) => {
        const state = legacyState();
        updateConfigMock.mockResolvedValueOnce(result as never);

        await expect(runToggle(true, state)).rejects.toThrow(
            "The server did not confirm the requested setup state"
        );
    });

    it("resetApp invokes reset-app", async () => {
        await resetApp();
        expect(mockInvoke).toHaveBeenCalledWith("reset-app");
    });
});

describe("toggleTutorialCompleted in versioned mode (the path production uses)", () => {
    it("confirms from a live event that arrives before the POST answer, without a reread", async () => {
        const store = versionedStore();
        const post = deferred<Awaited<ReturnType<typeof updateConfig>>>();
        updateConfigMock.mockReturnValueOnce(post.promise);

        const toggle = runVersionedToggle(true, store);
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 2, { setupState: "complete" })));
        post.resolve({ setup_state: "complete" });

        await expect(toggle).resolves.toBeUndefined();
        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ setup_state: "complete" });
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
    });

    it("confirms with one reread when no live event arrives", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(runVersionedToggle(true, store)).resolves.toBeUndefined();

        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ setup_state: "complete" });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config.setup_state).toBe("complete");
    });

    it("rejects when the reread still shows setup as required", async () => {
        const store = versionedStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { setupState: "required" }));

        await expect(runVersionedToggle(true, store)).rejects.toThrow(
            "The server did not confirm the requested setup state"
        );
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config.setup_state).toBe("required");
    });

    // Last on purpose: if this test fails before its second queued snapshot is used, no later test
    // in this file can receive that snapshot (clearAllMocks keeps queued answers).
    it("confirms with no stale warning when a newer event overtakes the reread", async () => {
        const store = versionedStore();
        const firstRead = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot
            .mockReturnValueOnce(firstRead.promise)
            .mockResolvedValueOnce(versionedSnapshot(GEN_A, 3, { setupState: "complete" }));

        const toggle = runVersionedToggle(true, store);
        await vi.waitFor(() => expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1));
        // This save is revision 2 and its own event has not arrived. While the reread is in flight, a
        // later change (revision 3) is announced; then the reread answers with revision 2.
        store.dispatch(acceptLiveVersionedConfigSnapshot(versionedSnapshot(GEN_A, 3, { setupState: "complete" })));
        firstRead.resolve(versionedSnapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(toggle).resolves.toBeUndefined();
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
        expect(store.getState().config.setup_state).toBe("complete");
        // The overtaken answer is not counted as a stale read, so Configuration stays healthy.
        expect(store.getState().bootstrap.resources.config).toMatchObject({ status: "ready", diagnostics: [] });
    });
});
