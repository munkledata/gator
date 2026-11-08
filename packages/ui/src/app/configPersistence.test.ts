import { configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    applyConfigSnapshot,
    confirmConfigCommit,
    createConfigPersistenceListener,
    nextConfigReadSeq,
    rereadConfig
} from "./configPersistence";
import ConfigReducer, { setConfig, type ConfigState } from "./slices/ConfigSlice";
import ConfigMutationReducer from "./slices/ConfigMutationSlice";
import BootstrapReducer from "./bootstrap";

const mockUpdateConfig = vi.mocked(updateConfig);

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

type TestStore = ReturnType<typeof testStore>;

/** Let every pending promise step and zero-delay timer run (with fake or real timers). */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 8; turn += 1) {
        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
        else await new Promise(resolve => setTimeout(resolve, 0));
    }
}

// Two daemon boots ("generations"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";
const GEN_B = "22222222-2222-4222-8222-222222222222";

// What the daemon's GET /api/v1/config/snapshot and its config-snapshot event carry.
function snapshot(
    generation: string,
    revision: number,
    overrides: Partial<ConfigSnapshotResult["config"]> = {}
): ConfigSnapshotResult {
    return {
        authority: { generation, revision },
        config: { ...SANITIZED_CONFIG_FIXTURE, ...overrides }
    };
}

const showEvent = (store: TestStore, value: ConfigSnapshotResult) =>
    applyConfigSnapshot(store.dispatch, store.getState, value, null);

// Like a running dashboard: it has shown revision 1 of generation A.
function runningStore(overrides: Partial<ConfigSnapshotResult["config"]> = {}): TestStore {
    const store = testStore();
    applyConfigSnapshot(store.dispatch, store.getState, snapshot(GEN_A, 1, overrides), nextConfigReadSeq());
    return store;
}

const status = (store: TestStore, key: keyof ConfigState) => store.getState().configMutations[key]?.status;

beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateConfig.mockResolvedValue(undefined);
    mockGetConfigSnapshot.mockRejectedValue(new Error("config snapshot unavailable"));
});

afterEach(() => {
    vi.useRealTimers();
});

describe("saving one setting", () => {
    it("shows the choice at once, posts only that key, then shows the re-read snapshot", async () => {
        const store = runningStore({ serverAddress: "https://rev1.example.test", socketPort: 1234 });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(
            snapshot(GEN_A, 2, { serverAddress: "https://x.example.test", socketPort: 2222 })
        );

        store.dispatch(setConfig({ name: "serverAddress", value: "https://x.example.test" }));
        expect(store.getState().config.serverAddress).toBe("https://x.example.test");
        expect(status(store, "serverAddress")).toBe("pending");
        await settle();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ serverAddress: "https://x.example.test" });
        // Nothing is read back until the POST has its answer.
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();

        post.resolve();
        await settle();
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
        expect(status(store, "serverAddress")).toBe("confirmed");
        expect(store.getState().config).toMatchObject({ serverAddress: "https://x.example.test", socketPort: 2222 });
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 2 });
    });

    it("does not save a value shown only locally (saveToDb false)", async () => {
        const store = runningStore();

        store.dispatch(setConfig({ name: "autoCaffeinate", value: true, saveToDb: false }));
        await settle();

        expect(store.getState().config.autoCaffeinate).toBe(true);
        expect(mockUpdateConfig).not.toHaveBeenCalled();
        expect(status(store, "autoCaffeinate")).toBeUndefined();
    });

    it("drops retired and unknown setting names before Redux state or transport", async () => {
        const store = testStore();
        for (const item of [
            { name: "computerId", value: "canonical-computer" },
            { name: "detected_imessage", value: "alias-account" },
            { name: "zrokReserveTunnel", value: true },
            { name: "zrok_reserved_name", value: "alias-reservation" },
            { name: "socketPort", value: "not-a-number" }
        ]) {
            store.dispatch({ type: setConfig.type, payload: item } as never);
        }
        store.dispatch({ type: setConfig.type, payload: null } as never);
        await settle();

        expect(store.getState().config).toEqual({});
        expect(store.getState().configMutations).toEqual({});
        expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("saves two different settings at the same time, each on its own", async () => {
        const store = runningStore({ startMinimized: false, hideDockIcon: false });
        const first = deferred<void>();
        const second = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        mockGetConfigSnapshot
            .mockResolvedValueOnce(snapshot(GEN_A, 2, { startMinimized: false, hideDockIcon: true }))
            .mockResolvedValueOnce(snapshot(GEN_A, 3, { startMinimized: true, hideDockIcon: true }));

        store.dispatch(setConfig({ name: "startMinimized", value: true }));
        store.dispatch(setConfig({ name: "hideDockIcon", value: true }));
        await settle();
        // No queue: the second write does not wait for the first.
        expect(mockUpdateConfig.mock.calls).toEqual([[{ startMinimized: true }], [{ hideDockIcon: true }]]);

        second.resolve();
        await settle();
        expect(status(store, "hideDockIcon")).toBe("confirmed");
        // The re-read (revision 2) does not yet have startMinimized, which is still pending: its choice stays.
        expect(status(store, "startMinimized")).toBe("pending");
        expect(store.getState().config.startMinimized).toBe(true);

        first.resolve();
        await settle();
        expect(status(store, "startMinimized")).toBe("confirmed");
        expect(store.getState().config).toMatchObject({ startMinimized: true, hideDockIcon: true });
    });
});

// 2026-11-02: the owner read Gator's "Allow this administrator action?" prompt for about a minute
// before pressing Continue (round 8 inventory 2.4; the case behind commit 731a7b27).
describe("a save that waits behind the Mac's native prompt", () => {
    it("stays saving with the waiting box after 15 s, and ends saved when a late yes lands", async () => {
        vi.useFakeTimers();
        const store = runningStore({ exposeAppleScreening: false });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { exposeAppleScreening: true }));

        store.dispatch(setConfig({ name: "exposeAppleScreening", value: true }));
        await vi.advanceTimersByTimeAsync(14_999);
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
        expect(status(store, "exposeAppleScreening")).toBe("pending");

        await vi.advanceTimersByTimeAsync(60_000);
        expect(status(store, "exposeAppleScreening")).toBe("pending");
        expect(store.getState().config.exposeAppleScreening).toBe(true);
        expect(mockGetConfigSnapshot).not.toHaveBeenCalled();

        post.resolve();
        await settle();
        expect(status(store, "exposeAppleScreening")).toBe("confirmed");
        expect(store.getState().config.exposeAppleScreening).toBe(true);
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
    });

    it("ends failed and shows the server's value when the owner declines the prompt", async () => {
        vi.useFakeTimers();
        const store = runningStore({ exposeAppleScreening: false });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 1, { exposeAppleScreening: false }));

        store.dispatch(setConfig({ name: "exposeAppleScreening", value: true }));
        await vi.advanceTimersByTimeAsync(75_000);
        expect(status(store, "exposeAppleScreening")).toBe("pending");
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);

        post.reject(new Error("administrator action cancelled"));
        await settle();
        expect(status(store, "exposeAppleScreening")).toBe("failed");
        expect(store.getState().config.exposeAppleScreening).toBe(false);
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
    });

    it("never sends a second write for a setting whose save is still pending", async () => {
        const store = runningStore({ exposeAppleScreening: false });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { exposeAppleScreening: true }));

        store.dispatch(setConfig({ name: "exposeAppleScreening", value: true }));
        // Its checkbox is disabled while it saves; only a stray dispatch can try again.
        store.dispatch(setConfig({ name: "exposeAppleScreening", value: false }));
        await settle();
        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ exposeAppleScreening: true });
        // The stray change is undone, so the page keeps showing the value that is being saved.
        expect(store.getState().config.exposeAppleScreening).toBe(true);

        post.resolve();
        await settle();
        expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
        expect(status(store, "exposeAppleScreening")).toBe("confirmed");
        expect(store.getState().config.exposeAppleScreening).toBe(true);
    });

    it.each([
        ["accepted", "confirmed"],
        ["declined", "failed"]
    ] as const)("ends a slow secret save %s only by the server's answer and forgets the secret", async (outcome, expected) => {
        vi.useFakeTimers();
        const store = runningStore();
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        // The server never shows a secret, so the re-read cannot confirm it either way.
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2));

        store.dispatch(setConfig({ name: "password", value: "correct-horse-battery-staple" }));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(status(store, "password")).toBe("pending");
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);

        if (outcome === "accepted") post.resolve();
        else post.reject(new Error("administrator action cancelled"));
        await settle();
        expect(status(store, "password")).toBe(expected);
        expect(store.getState().config).not.toHaveProperty("password");
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
    });

    it("keeps the waiting box while any slow save is still pending", async () => {
        vi.useFakeTimers();
        const store = runningStore();
        const first = deferred<void>();
        const second = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        mockGetConfigSnapshot.mockResolvedValue(snapshot(GEN_A, 2, { startMinimized: true, hideDockIcon: true }));

        store.dispatch(setConfig({ name: "startMinimized", value: true }));
        store.dispatch(setConfig({ name: "hideDockIcon", value: true }));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);

        first.resolve();
        await settle();
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(true);
        second.resolve();
        await settle();
        expect(store.getState().bootstrap.configWriteAwaitingSettlement).toBe(false);
    });
});

describe("how a save ends", () => {
    it("is saved when its own event already showed it before the POST answered", async () => {
        const store = runningStore({ serverAddress: "https://rev1.example.test" });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        // The usual order in production: the daemon announces the save (revision 2), then answers the
        // POST, and the re-read finds that same revision.
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { serverAddress: "https://mine.example.test" }));

        store.dispatch(setConfig({ name: "serverAddress", value: "https://mine.example.test" }));
        showEvent(store, snapshot(GEN_A, 2, { serverAddress: "https://mine.example.test" }));
        post.resolve();
        await settle();

        expect(status(store, "serverAddress")).toBe("confirmed");
        expect(store.getState().config.serverAddress).toBe("https://mine.example.test");
        expect(store.getState().bootstrap.resources.config).toMatchObject({ status: "ready", diagnostics: [] });
    });

    it("shows a newer value another save wrote while this one waited", async () => {
        const store = runningStore({ serverAddress: "https://rev1.example.test" });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { serverAddress: "https://mine.example.test" }));

        store.dispatch(setConfig({ name: "serverAddress", value: "https://mine.example.test" }));
        await settle();
        // This save is revision 2; another dashboard saved revision 3 before the re-read answered.
        showEvent(store, snapshot(GEN_A, 3, { serverAddress: "https://theirs.example.test" }));
        expect(store.getState().config.serverAddress).toBe("https://mine.example.test");
        post.resolve();
        await settle();

        // The server accepted this save, and the newest value is shown.
        expect(status(store, "serverAddress")).toBe("confirmed");
        expect(store.getState().config.serverAddress).toBe("https://theirs.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
    });

    it("is saved when the POST failed but the re-read shows the value", async () => {
        const store = runningStore({ startMinimized: false });
        mockUpdateConfig.mockRejectedValueOnce(new Error("the answer was lost after the save"));
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { startMinimized: true }));

        store.dispatch(setConfig({ name: "startMinimized", value: true }));
        await settle();

        expect(status(store, "startMinimized")).toBe("confirmed");
        expect(store.getState().config.startMinimized).toBe(true);
    });

    // Round 8 review: a TLS field whose last save failed saves again when it is left, even unchanged
    // (TlsField.tsx). Declining the Mac's prompt for that re-save once showed "saved".
    it("is not saved when the owner declines the prompt for a re-save of the value already shown", async () => {
        const store = runningStore({ acmeEmail: "owner@example.test" });
        const declined = (): Error => new Error("administrator action cancelled");
        // The owner changes the address and declines the prompt: the server's address is shown again.
        mockUpdateConfig.mockRejectedValueOnce(declined());
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 1, { acmeEmail: "owner@example.test" }));
        store.dispatch(setConfig({ name: "acmeEmail", value: "new@example.test" }));
        await settle();
        expect(status(store, "acmeEmail")).toBe("failed");
        expect(store.getState().config.acmeEmail).toBe("owner@example.test");

        // Leaving the field saves the address it shows again, and the owner declines again. The
        // re-read shows that same address, but nothing was saved.
        mockUpdateConfig.mockRejectedValueOnce(declined());
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 1, { acmeEmail: "owner@example.test" }));
        store.dispatch(setConfig({ name: "acmeEmail", value: "owner@example.test" }));
        await settle();
        expect(mockUpdateConfig).toHaveBeenLastCalledWith({ acmeEmail: "owner@example.test" });
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(2);
        expect(status(store, "acmeEmail")).toBe("failed");
        expect(store.getState().config.acmeEmail).toBe("owner@example.test");
    });

    it("is saved when the server says yes to a re-save of the value already shown", async () => {
        const store = runningStore({ acmeEmail: "owner@example.test" });
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { acmeEmail: "owner@example.test" }));

        store.dispatch(setConfig({ name: "acmeEmail", value: "owner@example.test" }));
        await settle();

        expect(status(store, "acmeEmail")).toBe("confirmed");
        expect(store.getState().config.acmeEmail).toBe("owner@example.test");
    });

    it("keeps an accepted value and reports the Configuration check when the re-read fails", async () => {
        const store = runningStore({ startMinimized: false });
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("snapshot read failed"));

        store.dispatch(setConfig({ name: "startMinimized", value: true }));
        await settle();

        expect(status(store, "startMinimized")).toBe("confirmed");
        expect(store.getState().config.startMinimized).toBe(true);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            diagnostics: ["startup.config.authority_reread_failed"]
        });
    });

    it("shows the last server value when both the POST and the re-read fail", async () => {
        const store = runningStore({ startMinimized: false });
        mockUpdateConfig.mockRejectedValueOnce(new Error("write rejected"));
        mockGetConfigSnapshot.mockRejectedValueOnce(new Error("snapshot read failed"));

        store.dispatch(setConfig({ name: "startMinimized", value: true }));
        await settle();

        expect(store.getState().configMutations.startMinimized).toEqual({
            status: "failed",
            error: "The setting could not be confirmed. The previous confirmed value is shown."
        });
        expect(store.getState().config.startMinimized).toBe(false);
    });

    it("removes a value the server does not have when its save fails", async () => {
        // The fixture has no hideDockIcon: an optional setting that was never saved.
        const store = runningStore();
        expect(store.getState().config).not.toHaveProperty("hideDockIcon");
        mockUpdateConfig.mockRejectedValueOnce(new Error("write rejected"));
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 1));

        store.dispatch(setConfig({ name: "hideDockIcon", value: true }));
        await settle();

        expect(status(store, "hideDockIcon")).toBe("failed");
        expect(store.getState().config).not.toHaveProperty("hideDockIcon");
    });

    it("before any snapshot, rolls a failed save back to the value shown before it", async () => {
        const store = testStore({ startMinimized: true });
        mockUpdateConfig.mockRejectedValueOnce(new Error("write rejected"));

        store.dispatch(setConfig({ name: "startMinimized", value: false }));
        await settle();

        expect(status(store, "startMinimized")).toBe("failed");
        expect(store.getState().config.startMinimized).toBe(true);
    });

    it.each([
        "password",
        "cloudflareDdnsApiToken",
        "messageBackupSmbPassword"
    ] as const)("forgets the staged secret %s after a successful save", async secretKey => {
        const store = runningStore();
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2));

        store.dispatch(setConfig({ name: secretKey, value: "correct-horse-battery-staple" }));
        expect(store.getState().config[secretKey]).toBe("correct-horse-battery-staple");
        await settle();

        expect(mockUpdateConfig).toHaveBeenCalledExactlyOnceWith({ [secretKey]: "correct-horse-battery-staple" });
        expect(store.getState().config).not.toHaveProperty(secretKey);
        expect(store.getState().configMutations[secretKey]).toEqual({ status: "confirmed", error: null });
    });
});

describe("which snapshot is shown", () => {
    it("applies a newer revision of the same boot and ignores equal and older ones", () => {
        const store = runningStore({ serverAddress: "https://rev1.example.test" });

        expect(showEvent(store, snapshot(GEN_A, 3, { serverAddress: "https://rev3.example.test" }))).toEqual([]);
        expect(showEvent(store, snapshot(GEN_A, 3, { serverAddress: "https://equal.example.test" }))).toBeNull();
        expect(showEvent(store, snapshot(GEN_A, 2, { serverAddress: "https://older.example.test" }))).toBeNull();

        expect(store.getState().config.serverAddress).toBe("https://rev3.example.test");
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_A, revision: 3 });
    });

    it("keeps a pending choice when a snapshot arrives, and updates every other setting", async () => {
        const store = runningStore({ serverAddress: "https://rev1.example.test", socketPort: 1234 });
        const post = deferred<void>();
        mockUpdateConfig.mockReturnValueOnce(post.promise);

        store.dispatch(setConfig({ name: "serverAddress", value: "https://typed.example.test" }));
        await settle();
        showEvent(store, snapshot(GEN_A, 2, { serverAddress: "https://other.example.test", socketPort: 4321 }));

        expect(store.getState().config.serverAddress).toBe("https://typed.example.test");
        expect(store.getState().config.socketPort).toBe(4321);
        expect(store.getState().bootstrap.configServerValues?.serverAddress).toBe("https://other.example.test");

        post.reject(new Error("write rejected"));
        await settle();
        expect(store.getState().config.serverAddress).toBe("https://other.example.test");
    });

    it("removes an optional setting a newer snapshot no longer has", () => {
        const store = runningStore({ startMinimized: true });
        expect(store.getState().config.startMinimized).toBe(true);

        showEvent(store, snapshot(GEN_A, 2));

        expect(store.getState().config).not.toHaveProperty("startMinimized");
    });

    it("never applies an event from another boot, and applies that boot's snapshot from a read", async () => {
        const store = runningStore({ socketPort: 1234 });

        expect(showEvent(store, snapshot(GEN_B, 9, { socketPort: 9999 }))).toBeNull();
        expect(store.getState().config.socketPort).toBe(1234);

        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_B, 2, { socketPort: 3579 }));
        await expect(rereadConfig(store.dispatch, store.getState)).resolves.toBe(true);

        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_B, revision: 2 });
        expect(store.getState().config.socketPort).toBe(3579);
    });

    it("lets the later-sent of two reads win across a daemon restart", () => {
        const store = runningStore({ socketPort: 1234 });
        const olderRead = nextConfigReadSeq();
        const newerRead = nextConfigReadSeq();

        // The newer read reached the restarted daemon (boot B); the older one answers late from boot A.
        applyConfigSnapshot(store.dispatch, store.getState, snapshot(GEN_B, 1, { socketPort: 2222 }), newerRead);
        const late = applyConfigSnapshot(store.dispatch, store.getState, snapshot(GEN_A, 7, { socketPort: 7777 }), olderRead);

        expect(late).toBeNull();
        expect(store.getState().bootstrap.configAuthority).toEqual({ generation: GEN_B, revision: 1 });
        expect(store.getState().config.socketPort).toBe(2222);
    });

    it("reports unknown fields as a diagnostic and shows the rest", () => {
        const store = testStore();
        const withUnknown = {
            ...snapshot(GEN_A, 1),
            config: { ...SANITIZED_CONFIG_FIXTURE, removed_plugin_setting: true }
        } as ConfigSnapshotResult;

        expect(showEvent(store, withUnknown)).toEqual(["Ignored 1 unsupported config-snapshot field"]);
        expect(store.getState().config).not.toHaveProperty("removed_plugin_setting");
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            diagnostics: ["Ignored 1 unsupported config-snapshot field"]
        });
    });

    it("stops waiting for a re-read after 15 s and keeps the last snapshot", async () => {
        vi.useFakeTimers();
        const store = runningStore({ socketPort: 1234 });
        mockGetConfigSnapshot.mockReturnValueOnce(new Promise(() => undefined));

        const reread = rereadConfig(store.dispatch, store.getState);
        await vi.advanceTimersByTimeAsync(14_999);
        expect(store.getState().bootstrap.resources.config.diagnostics).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);

        await expect(reread).resolves.toBe(false);
        expect(store.getState().bootstrap.resources.config).toMatchObject({
            status: "degraded",
            diagnostics: ["startup.config.authority_reread_timed_out"]
        });
        expect(store.getState().config.socketPort).toBe(1234);
    });
});

// The setup-state and connection-mode saves use confirmConfigCommit. Their own tests are in
// GeneralActions.test.ts and ProxyActions.test.ts.
describe("confirmConfigCommit", () => {
    it("reads the config back and checks the server's values", async () => {
        const store = runningStore({ setupState: "required" });
        mockGetConfigSnapshot.mockResolvedValueOnce(snapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(
            confirmConfigCommit(store.dispatch, store.getState, config => config.setupState === "complete")
        ).resolves.toBe(true);
        expect(mockGetConfigSnapshot).toHaveBeenCalledTimes(1);
    });

    it("counts a change an event already showed when the read fails", async () => {
        const store = runningStore({ setupState: "required" });
        showEvent(store, snapshot(GEN_A, 2, { setupState: "complete" }));

        await expect(
            confirmConfigCommit(store.dispatch, store.getState, config => config.setupState === "complete")
        ).resolves.toBe(true);
    });

    it("answers no before any snapshot has been shown", async () => {
        const store = testStore();

        await expect(confirmConfigCommit(store.dispatch, store.getState, () => true)).resolves.toBe(false);
    });
});
