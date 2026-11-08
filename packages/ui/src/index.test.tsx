import { describe, expect, it, vi } from "vitest";

// Importing the entry module subscribes it to daemon events and renders the app. Record each
// subscription instead of opening a socket, and skip the real render.
const { listeners, refreshAfterReconnect } = vi.hoisted(() => ({
    listeners: new Map<string, (data: unknown) => void>(),
    // A thunk that does nothing: this file checks only when the entry point asks for the re-read.
    refreshAfterReconnect: vi.fn(() => () => Promise.resolve())
}));

vi.mock("lib/apiClient", async importOriginal => ({
    ...(await importOriginal<typeof import("lib/apiClient")>()),
    onEvent: (event: string, listener: (data: unknown) => void) => {
        listeners.set(event, listener);
    }
}));
vi.mock("./app/bootstrap", async importOriginal => ({
    ...(await importOriginal<typeof import("./app/bootstrap")>()),
    refreshAfterReconnect
}));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: () => undefined }) }));
vi.mock("./app/App", () => ({ default: () => null }));

import { AdminDashboardEvents, SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { daemonConnected, daemonDisconnected } from "lib/daemonConnection";
import { store } from "./app/store";
import "./index";

describe("dashboard entry point", () => {
    it("applies config snapshot events and does not listen to the retired config-update event", () => {
        expect([...listeners.keys()]).toContain(AdminDashboardEvents.configSnapshot.name);
        expect([...listeners.keys()]).not.toContain("config-update");

        listeners.get(AdminDashboardEvents.configSnapshot.name)?.({
            authority: { generation: "11111111-1111-4111-8111-111111111111", revision: 1 },
            config: { ...SANITIZED_CONFIG_FIXTURE, socketPort: 4321 }
        });

        expect(store.getState().bootstrap.configAuthority).toEqual({
            generation: "11111111-1111-4111-8111-111111111111",
            revision: 1
        });
        expect(store.getState().config.socketPort).toBe(4321);
    });

    it("re-reads the settings and alerts after a reconnect, not after the first connect", () => {
        daemonConnected();
        expect(refreshAfterReconnect).not.toHaveBeenCalled();

        daemonDisconnected();
        daemonConnected();
        expect(refreshAfterReconnect).toHaveBeenCalledOnce();
    });
});
