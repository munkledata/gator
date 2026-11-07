import { configureStore } from "@reduxjs/toolkit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetConfigSnapshot } = vi.hoisted(() => ({
    mockGetConfigSnapshot: vi.fn()
}));

vi.mock("lib/apiClient", () => ({ invoke: vi.fn() }));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        getConfigSnapshot: mockGetConfigSnapshot
    }
}));
vi.mock("./utils/IpcUtils", () => ({ updateConfig: vi.fn() }));

import { SANITIZED_CONFIG_FIXTURE, type ConfigSnapshotResult } from "@bluebubbles/admin-contract";
import { updateConfig } from "./utils/IpcUtils";
import {
    configAuthorityRereadRequested,
    confirmConfigCommit,
    createConfigPersistenceListener,
    serverConfigSnapshotReceived
} from "./configPersistence";
import type { ConfigItem } from "./configContract";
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

// Two daemon boots ("generations"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";
const GEN_B = "22222222-2222-4222-8222-222222222222";

// What the daemon's GET /api/v1/config/snapshot returns.
function versionedSnapshot(
    generation: string,
    revision: number,
    overrides: Partial<ConfigSnapshotResult["config"]> = {}
): ConfigSnapshotResult {
    return {
        authority: { generation, revision },
        config: { ...SANITIZED_CONFIG_FIXTURE, ...overrides }
    };
}

// The action a same-generation reread, or a live config-snapshot event with no unsupported
// fields, dispatches once the dashboard accepts revision `revision` of generation A.
function acceptedSnapshot(revision: number, items: ConfigItem[]) {
    return serverConfigSnapshotReceived({
        authority: { generation: GEN_A, revision },
        items,
        advanceRevision: true,
        allowGenerationChange: false,
        diagnostics: []
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfigSnapshot.mockRejectedValue(new Error("config authority unavailable"));
});

describe("config persistence listener", () => {
    it.each(["resolve", "reject"] as const)("keeps a timed-out write visible and ordered until its late %s", async settlement => {
        vi.useFakeTimers();
        try {
            const first = deferred<Record<string, unknown>>();
            const second = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            const store = testStore({ serverAddress: "original" });
            store.dispatch(setConfig({ name: "serverAddress", value: "older" }));
            await vi.advanceTimersByTimeAsync(0);
            store.dispatch(setConfig({ name: "serverAddress", value: "newer" }));
            await vi.advanceTimersByTimeAsync(15_000);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
            expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
            expect(store.getState().config.serverAddress).toBe("newer");
            if (settlement === "resolve") first.resolve({ serverAddress: "older" });
            else first.reject(new Error("late transport rejection"));
            await vi.advanceTimersByTimeAsync(0);
            expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
            second.resolve({ serverAddress: "newer" });
            await vi.advanceTimersByTimeAsync(0);
            expect(store.getState().config.serverAddress).toBe("newer");
            expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("marks a save that gets no answer as uncertain after exactly 15 s", async () => {
        vi.useFakeTimers();
        try {
            mockUpdateConfig.mockReturnValueOnce(new Promise(() => undefined));
            const store = testStore({ serverAddress: "original" });

            store.dispatch(setConfig({ name: "serverAddress", value: "optimistic" }));
            await vi.advanceTimersByTimeAsync(14_999);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
            expect(store.getState().configMutations.serverAddress?.status).toBe("pending");

            await vi.advanceTimersByTimeAsync(1);
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps reducers pure and sends one batched daemon patch", async () => {
        mockUpdateConfig.mockResolvedValue({ socketPort: 4321, serverAddress: "https://example.test" });
        const store = testStore();

        store.dispatch(setConfigBulk([
            { name: "socketPort", value: 4321 },
            { name: "autoCaffeinate", value: true, saveToDb: false },
            { name: "serverAddress", value: "https://example.test" }
        ]));
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            socketPort: 4321,
            serverAddress: "https://example.test"
        });
        expect(store.getState().config).toEqual({
            socketPort: 4321,
            autoCaffeinate: true,
            serverAddress: "https://example.test"
        });
        expect(store.getState().configMutations.socketPort?.status).toBe("confirmed");
    });

    it("rolls back an existing value and removes a newly introduced key after rejection", async () => {
        mockUpdateConfig.mockRejectedValue(new Error("native confirmation cancelled"));
        const store = testStore({ serverAddress: "before" });

        store.dispatch(setConfigBulk([
            { name: "serverAddress", value: "optimistic" },
            { name: "autoCaffeinate", value: true }
        ]));
        expect(store.getState().config).toEqual({ serverAddress: "optimistic", autoCaffeinate: true });
        expect(store.getState().configMutations.serverAddress?.status).toBe("pending");
        await flushEffects();

        expect(store.getState().config).toEqual({ serverAddress: "before" });
        expect(store.getState().configMutations.serverAddress).toEqual({
            status: "failed",
            error: "The setting could not be confirmed. The previous confirmed value is shown."
        });
    });

    it("does not let an older failed request overwrite a newer confirmed choice", async () => {
        const first = deferred<Record<string, unknown>>();
        const second = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const store = testStore({ proxyService: "initial" });

        store.dispatch(setConfig({ name: "proxyService", value: "older" }));
        store.dispatch(setConfig({ name: "proxyService", value: "newer" }));
        first.reject(new Error("older request failed"));
        second.resolve({ proxyService: "newer" });
        await flushEffects();

        expect(store.getState().config.proxyService).toBe("newer");
        expect(store.getState().configMutations.proxyService?.status).toBe("confirmed");
    });

    it("rolls two failed writes back to the last authoritative value, not an optimistic intermediate", async () => {
        mockUpdateConfig.mockRejectedValue(new Error("write rejected"));
        const store = testStore({ proxyService: "confirmed" });

        store.dispatch(setConfig({ name: "proxyService", value: "older-optimistic" }));
        store.dispatch(setConfig({ name: "proxyService", value: "newer-optimistic" }));
        await flushEffects();
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
        expect(store.getState().config.proxyService).toBe("confirmed");
    });

    it("uses an older confirmed write as the rollback point for a newer rejected write", async () => {
        mockUpdateConfig
            .mockResolvedValueOnce({ proxyService: "older-confirmed" })
            .mockRejectedValueOnce(new Error("newer write rejected"));
        const store = testStore({ proxyService: "initial" });

        store.dispatch(setConfig({ name: "proxyService", value: "older-confirmed" }));
        store.dispatch(setConfig({ name: "proxyService", value: "newer-optimistic" }));
        await flushEffects();
        await flushEffects();

        expect(store.getState().config.proxyService).toBe("older-confirmed");
    });

    it("applies a server-normalized value only to the still-current request", async () => {
        mockUpdateConfig.mockResolvedValue({ serverAddress: "https://normalized.example" });
        const store = testStore({ serverAddress: "https://initial.example" });

        store.dispatch(setConfig({ name: "serverAddress", value: "https://NORMALIZED.example" }));
        await flushEffects();

        expect(store.getState().config.serverAddress).toBe("https://normalized.example");
    });

    it("refreshes unrequested fields from the daemon's complete authoritative response", async () => {
        mockUpdateConfig.mockResolvedValue({
            socketPort: 4321,
            serverAddress: "https://server-authoritative.example"
        });
        const store = testStore({
            socketPort: 1234,
            serverAddress: "https://stale-renderer.example"
        });

        store.dispatch(setConfig({ name: "socketPort", value: 4321 }));
        await flushEffects();

        expect(store.getState().config).toEqual({
            socketPort: 4321,
            serverAddress: "https://server-authoritative.example"
        });
    });

    it("confirms an unrelated write and records normalized authoritative fields", async () => {
        mockUpdateConfig.mockResolvedValue({
            serverAddress: "https://confirmed.example",
            autoStartMethod: "login-item",
            tunnelProvider: "none",
            proxyService: ""
        });
        const store = testStore({
            serverAddress: "https://before.example",
            autoStartMethod: "unset",
            tunnelProvider: "lan",
            proxyService: "Zrok"
        });

        store.dispatch(setConfig({ name: "serverAddress", value: "https://confirmed.example" }));
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            serverAddress: "https://confirmed.example"
        });
        expect(store.getState().config).toEqual({
            serverAddress: "https://confirmed.example",
            autoStartMethod: "login-item",
            tunnelProvider: "none",
            proxyService: ""
        });
        expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
    });

    it("applies a live server snapshot without writing it back to the daemon", async () => {
        const store = testStore({ serverAddress: "https://stale.example" });

        store.dispatch(acceptedSnapshot(1, [
            { name: "serverAddress", value: "https://live.example", saveToDb: false }
        ]));
        await flushEffects();

        expect(store.getState().config.serverAddress).toBe("https://live.example");
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("keeps a newer optimistic value visible when an older live snapshot arrives", async () => {
        const write = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(write.promise);
        // The reread that follows the confirmed write finds it saved as revision 2.
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { proxyService: "newer-optimistic" })
        );
        const store = testStore({ proxyService: "confirmed" });

        store.dispatch(setConfig({ name: "proxyService", value: "newer-optimistic" }));
        store.dispatch(acceptedSnapshot(1, [
            { name: "proxyService", value: "older-live-snapshot", saveToDb: false }
        ]));

        expect(store.getState().config.proxyService).toBe("newer-optimistic");
        expect(store.getState().configMutations.proxyService?.status).toBe("pending");

        write.resolve({ proxyService: "newer-optimistic" });
        await flushEffects();

        expect(store.getState().config.proxyService).toBe("newer-optimistic");
        expect(store.getState().configMutations.proxyService?.status).toBe("confirmed");
    });

    it("rolls a rejected pending write back to the latest live server snapshot", async () => {
        const write = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(write.promise);
        const store = testStore({ proxyService: "initial" });

        store.dispatch(setConfig({ name: "proxyService", value: "newer-optimistic" }));
        store.dispatch(acceptedSnapshot(1, [
            { name: "proxyService", value: "latest-server-truth", saveToDb: false }
        ]));
        write.reject(new Error("write rejected"));
        await flushEffects();

        expect(store.getState().config.proxyService).toBe("latest-server-truth");
        expect(store.getState().configMutations.proxyService?.status).toBe("failed");
    });

    it("rolls back when a confirmation violates the reviewed response contract", async () => {
        // Preserve hostile-response coverage without widening the production config result type.
        resolveUncheckedUpdateConfigOnce({ unexpected_server_field: true });
        const store = testStore({ serverAddress: "before" });

        store.dispatch(setConfig({ name: "serverAddress", value: "optimistic" }));
        await flushEffects();

        expect(store.getState().config.serverAddress).toBe("before");
        expect(store.getState().configMutations.serverAddress?.status).toBe("failed");
    });

    it("rolls back when a non-secret requested field is absent from confirmation", async () => {
        mockUpdateConfig.mockResolvedValue({ socketPort: 1234 });
        const store = testStore({ serverAddress: "before" });

        store.dispatch(setConfig({ name: "serverAddress", value: "optimistic" }));
        await flushEffects();

        expect(store.getState().config.serverAddress).toBe("before");
        expect(store.getState().configMutations.serverAddress?.status).toBe("failed");
    });

    it("ignores malformed bulk action members before the persistence listener", async () => {
        mockUpdateConfig.mockResolvedValue({ serverAddress: "https://safe.example" });
        const store = testStore();

        expect(() => store.dispatch({
            type: setConfigBulk.type,
            payload: [
                null,
                { name: "removed_plugin_setting", value: true },
                { name: "socketPort", value: "not-a-number" },
                { name: "serverAddress", value: "https://safe.example" }
            ]
        } as never)).not.toThrow();
        expect(() => store.dispatch({ type: setConfigBulk.type, payload: null } as never)).not.toThrow();
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({
            serverAddress: "https://safe.example"
        });
        expect(store.getState().config.serverAddress).toBe("https://safe.example");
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
        store.dispatch(acceptedSnapshot(1, staleItems as never));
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
        store.dispatch(acceptedSnapshot(1, staleItems as never));
        await flushEffects();

        expect(store.getState().config).toEqual({});
        expect(store.getState().configMutations).toEqual({});
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it.each([
        "password",
        "cloudflareDdnsApiToken",
        "messageBackupSmbPassword"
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

describe("versioned authority", () => {
    // Like a running dashboard: revision 1 of daemon generation A is the accepted config.
    function versionedStore() {
        const store = testStore();
        store.dispatch(serverConfigSnapshotReceived({
            authority: { generation: GEN_A, revision: 1 },
            items: [
                { name: "serverAddress", value: "https://rev1.example.test", saveToDb: false },
                { name: "socketPort", value: 1234, saveToDb: false }
            ],
            advanceRevision: true,
            allowGenerationChange: false,
            diagnostics: []
        }));
        return store;
    }

    it("adopts a newer revision from a commit reread", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { serverAddress: "https://rev2.example.test" })
        );
        const store = versionedStore();

        store.dispatch(configAuthorityRereadRequested({ reason: "commit" }));
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(true);
        await flushEffects();

        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
        expect(store.getState().config.serverAddress).toBe("https://rev2.example.test");
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("treats an answer older than the reread target as stale and keeps the current config", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 4, { serverAddress: "https://rev4.example.test" })
        );
        const store = versionedStore();

        // The reread was asked for revision 5, so a revision-4 answer is already out of date.
        store.dispatch(configAuthorityRereadRequested({
            reason: "generation",
            targetGeneration: GEN_A,
            targetRevision: 5
        }));
        await flushEffects();

        expect(store.getState().bootstrap.resources.config.diagnostics).toContain(
            "startup.config.authority_reread_stale"
        );
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 1 });
        expect(store.getState().config.serverAddress).toBe("https://rev1.example.test");
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
    });

    it("accepts the new generation's answer to a generation reread", async () => {
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_B, 3, { serverAddress: "https://gen-b.example.test" })
        );
        const store = versionedStore();

        store.dispatch(configAuthorityRereadRequested({
            reason: "generation",
            targetGeneration: GEN_B,
            targetRevision: 3
        }));
        await flushEffects();

        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_B, revision: 3 });
        expect(store.getState().config.serverAddress).toBe("https://gen-b.example.test");
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
    });

    it("reports a reread that never answers after 15 seconds and keeps the last good config", async () => {
        vi.useFakeTimers();
        try {
            mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));
            const store = versionedStore();

            store.dispatch(configAuthorityRereadRequested({ reason: "commit" }));
            await vi.advanceTimersByTimeAsync(14_999);
            expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(true);

            await vi.advanceTimersByTimeAsync(1);
            expect(store.getState().bootstrap.resources.config.diagnostics).toContain(
                "startup.config.authority_reread_timed_out"
            );
            expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
            expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 1 });
            expect(store.getState().config.serverAddress).toBe("https://rev1.example.test");
        } finally {
            vi.useRealTimers();
        }
    });

    it("rolls a failed save back 15 s after its reread request, even when it joined a reread still running", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            // Another reread is already running when the failed save asks for one, and no read ever answers.
            mockGetConfigSnapshot
                .mockReturnValueOnce(new Promise(() => undefined))
                .mockReturnValueOnce(new Promise(() => undefined));
            store.dispatch(configAuthorityRereadRequested({ reason: "commit" }));
            await vi.advanceTimersByTimeAsync(5_000);

            mockUpdateConfig.mockRejectedValueOnce(new Error("write rejected"));
            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            // At 15 s the first read gives up and the shared reread starts its second read, which
            // would give up only at 30 s. The failed save must not wait for that.
            await vi.advanceTimersByTimeAsync(14_999);
            expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(2);
            expect(store.getState().configMutations.serverAddress?.status).toBe("pending");

            await vi.advanceTimersByTimeAsync(1);
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");
            expect(store.getState().config.serverAddress).toBe("https://rev1.example.test");
        } finally {
            vi.useRealTimers();
        }
    });

    // 2026-11-02: the owner read Gator's "Allow this administrator action?" prompt for about a
    // minute before pressing Continue. The save landed, but the 15 s observer had already shown it
    // failed, and the failure stayed on screen even after the late reread showed the saved value.
    async function settleTimers(): Promise<void> {
        for (let turn = 0; turn < 6; turn += 1) await vi.advanceTimersByTimeAsync(0);
    }

    it("reports a timed-out save as saved once its late answer lands and the reread shows the requested value", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            const write = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(write.promise);
            // While the prompt is open the server still has revision 1; after Continue, revision 2.
            mockGetConfigSnapshot
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 1, { serverAddress: "https://rev1.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { serverAddress: "https://x.example.test" }));

            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            await vi.advanceTimersByTimeAsync(15_000);
            await settleTimers();
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");

            write.resolve({ serverAddress: "https://x.example.test" });
            await settleTimers();
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
            expect(store.getState().config.serverAddress).toBe("https://x.example.test");
            expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps a timed-out save failed when the late answer did not save the requested value", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            const write = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(write.promise);
            mockGetConfigSnapshot
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 1, { serverAddress: "https://rev1.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { serverAddress: "https://rev1.example.test" }));

            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            await vi.advanceTimersByTimeAsync(15_000);
            await settleTimers();
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");

            // For example the owner pressed Cancel on the native prompt.
            write.reject(new Error("The owner declined the administrator prompt"));
            await settleTimers();
            expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
            expect(store.getState().config.serverAddress).toBe("https://rev1.example.test");
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("lets a newer change to the same field win over a timed-out save's late answer", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            const first = deferred<Record<string, unknown>>();
            const second = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            // Rereads: at the timeout, after the late answer, then the newer save's commit reread.
            mockGetConfigSnapshot
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 1, { serverAddress: "https://rev1.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { serverAddress: "https://x.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 3, { serverAddress: "https://y.example.test" }));

            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            await vi.advanceTimersByTimeAsync(15_000);
            await settleTimers();
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");

            // A newer choice queues behind the unsettled write.
            store.dispatch(setConfig({ name: "serverAddress", value: "https://y.example.test" }));
            await settleTimers();
            first.resolve({ serverAddress: "https://x.example.test" });
            await settleTimers();
            // The late answer must not mark the field saved while the newer choice is pending.
            expect(store.getState().configMutations.serverAddress?.status).toBe("pending");
            expect(store.getState().config.serverAddress).toBe("https://y.example.test");
            expect(mockUpdateConfig).toHaveBeenLastCalledWith({ serverAddress: "https://y.example.test" });

            second.resolve({ serverAddress: "https://y.example.test" });
            await settleTimers();
            expect(store.getState().config.serverAddress).toBe("https://y.example.test");
            expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not report a field saved while a newer save of the same value is still running", async () => {
        vi.useFakeTimers();
        try {
            const store = versionedStore();
            const first = deferred<Record<string, unknown>>();
            const second = deferred<Record<string, unknown>>();
            mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            mockGetConfigSnapshot
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 1, { serverAddress: "https://rev1.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 2, { serverAddress: "https://x.example.test" }))
                .mockResolvedValueOnce(versionedSnapshot(GEN_A, 3, { serverAddress: "https://x.example.test" }));

            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            await vi.advanceTimersByTimeAsync(15_000);
            await settleTimers();
            expect(store.getState().configMutations.serverAddress?.status).toBe("failed");

            // The owner tries the same value again; it queues behind the unsettled first save.
            store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
            await settleTimers();
            first.resolve({ serverAddress: "https://x.example.test" });
            await settleTimers();
            expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
            expect(store.getState().configMutations.serverAddress?.status).toBe("pending");

            second.resolve({ serverAddress: "https://x.example.test" });
            await settleTimers();
            expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        } finally {
            vi.useRealTimers();
        }
    });

    it("confirms a write with one POST, then one reread that supplies the other fields", async () => {
        const post = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        const reread = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(reread.promise);
        const store = versionedStore();

        store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
        await flushEffects();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ serverAddress: "https://x.example.test" });
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();

        // The POST answer carries no revision, so its unrelated socketPort is not shown.
        post.resolve({ serverAddress: "https://x.example.test", socketPort: 1111 });
        await flushEffects();
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().config.socketPort).toBe(1234);

        reread.resolve(versionedSnapshot(GEN_A, 2, {
            serverAddress: "https://x.example.test",
            socketPort: 2222
        }));
        await flushEffects();

        expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
        expect(store.getState().config.serverAddress).toBe("https://x.example.test");
        expect(store.getState().config.socketPort).toBe(2222);
    });

    it("confirms a save whose own event arrives before the POST answer, with no stale warning", async () => {
        const post = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(
            versionedSnapshot(GEN_A, 2, { serverAddress: "https://mine.example.test" })
        );
        const store = versionedStore();

        store.dispatch(setConfig({ name: "serverAddress", value: "https://mine.example.test" }));
        await flushEffects();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ serverAddress: "https://mine.example.test" });

        // The usual order in production: the daemon announces this save (revision 2) before it
        // answers the POST, so the follow-up reread finds that same revision, not a newer one.
        store.dispatch(serverConfigSnapshotReceived({
            authority: { generation: GEN_A, revision: 2 },
            items: [
                { name: "serverAddress", value: "https://mine.example.test", saveToDb: false },
                { name: "socketPort", value: 1234, saveToDb: false }
            ],
            advanceRevision: true,
            allowGenerationChange: false,
            diagnostics: []
        }));
        post.resolve({ serverAddress: "https://mine.example.test" });
        await flushEffects();

        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");
        expect(store.getState().config.serverAddress).toBe("https://mine.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
        // The reread has finished, and an equal revision is normal, not stale: Configuration stays healthy.
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
        expect(store.getState().bootstrap.resources.config).toMatchObject({ status: "ready", diagnostics: [] });
    });

    it("lets the follow-up reread settle a save announced while this POST was in flight", async () => {
        const post = deferred<Record<string, unknown>>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        const reread = deferred<ConfigSnapshotResult>();
        mockGetConfigSnapshot.mockReturnValueOnce(reread.promise);
        const store = versionedStore();

        store.dispatch(setConfig({ name: "serverAddress", value: "https://mine.example.test" }));
        // Let the write leave the queue, so the POST is really on its way before anything else happens.
        await flushEffects();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ serverAddress: "https://mine.example.test" });

        // While the POST is in flight, another save of the same field is announced as revision 2.
        store.dispatch(serverConfigSnapshotReceived({
            authority: { generation: GEN_A, revision: 2 },
            items: [
                { name: "serverAddress", value: "https://theirs.example.test", saveToDb: false },
                { name: "socketPort", value: 1234, saveToDb: false }
            ],
            advanceRevision: true,
            allowGenerationChange: false,
            diagnostics: []
        }));

        expect(store.getState().config.serverAddress).toBe("https://mine.example.test");
        expect(store.getState().configMutations.serverAddress?.status).toBe("pending");

        post.resolve({ serverAddress: "https://mine.example.test" });
        await flushEffects();

        // Known limitation, not a requirement: the POST answer carries no revision, so the dashboard
        // does not know which save the daemon applied last. For now it briefly shows the revision-2
        // value, marked confirmed, until the reread below (review findings A16-4 and A16-2). A fix
        // that gives the POST answer its own revision may rightly change what these two checks see.
        expect(store.getState().config.serverAddress).toBe("https://theirs.example.test");
        expect(store.getState().configMutations.serverAddress?.status).toBe("confirmed");

        // The reread that follows every versioned write then shows the daemon's latest config.
        reread.resolve(versionedSnapshot(GEN_A, 3, { serverAddress: "https://mine.example.test" }));
        await flushEffects();

        expect(store.getState().config.serverAddress).toBe("https://mine.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
    });
});

// The setup-state and connection-mode saves go through confirmConfigCommit. Their tests
// (GeneralActions.test.ts, ProxyActions.test.ts) cover it in versioned mode, which they require.
describe("confirmConfigCommit", () => {
    it("answers no, without a reread, while the dashboard has no versioned config", async () => {
        // A reread would answer with the change, so only the mode check keeps the answer "no".
        mockGetConfigSnapshot.mockResolvedValue(
            versionedSnapshot(GEN_A, 2, { serverAddress: "https://x.example.test" })
        );
        const store = testStore();
        expect(store.getState().bootstrap.configAuthorityMode).toBe("unknown");

        await expect(confirmConfigCommit(
            store.dispatch,
            store.getState,
            { generation: GEN_A, revision: 1 },
            config => config.serverAddress === "https://x.example.test"
        )).resolves.toBe(false);
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();
        expect(store.getState().bootstrap.configAuthorityRereadInFlight).toBe(false);
    });
});
