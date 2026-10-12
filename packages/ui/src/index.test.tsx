import { describe, expect, it, vi } from "vitest";

// Importing the entry module subscribes it to daemon events and renders the app. Record each
// subscription instead of opening a socket, and skip the real render.
const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, (data: unknown) => void>() }));

vi.mock("lib/apiClient", async importOriginal => ({
    ...(await importOriginal<typeof import("lib/apiClient")>()),
    onEvent: (event: string, listener: (data: unknown) => void) => {
        listeners.set(event, listener);
    }
}));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: () => undefined }) }));
vi.mock("./app/App", () => ({ default: () => null }));

import { AdminDashboardEvents, SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { store } from "./app/store";
import "./index";

describe("dashboard entry point", () => {
    it("applies versioned config snapshots and does not listen to the legacy config-update event", () => {
        expect([...listeners.keys()]).toContain(AdminDashboardEvents.configSnapshot.name);
        expect([...listeners.keys()]).not.toContain(AdminDashboardEvents.configUpdate.name);

        listeners.get(AdminDashboardEvents.configSnapshot.name)?.({
            authority: { generation: "11111111-1111-4111-8111-111111111111", revision: 1 },
            config: { ...SANITIZED_CONFIG_FIXTURE, socketPort: 4321 }
        });

        expect(store.getState().bootstrap.configAuthorityMode).toBe("versioned");
        expect(store.getState().config.socket_port).toBe(4321);
    });
});
