import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { invoke } from "lib/apiClient";
import { store } from "../../store";
import { setConfig } from "../../slices/ConfigSlice";
import { ZrokReserveTunnelField } from "./ZrokReserveTunnelField";

afterEach(cleanup);
beforeEach(() => {
    store.dispatch(setConfig({ name: "zrok_reserve_tunnel", value: false, saveToDb: false }));
    vi.mocked(invoke).mockClear();
});

describe("ZrokReserveTunnelField", () => {
    test("reflects the stored checked state and renders default help text", () => {
        renderWithProviders(<ZrokReserveTunnelField />, { preloadedState: { config: { zrok_reserve_tunnel: true } } });

        expect(screen.getByRole("checkbox", { name: "Reserve a Static Subdomain" })).toBeChecked();
        expect(screen.getByText(/create a reserved tunnel with Zrok/)).toBeInTheDocument();
    });

    test("renders unchecked when the store value is absent", () => {
        renderWithProviders(<ZrokReserveTunnelField />);
        expect(screen.getByRole("checkbox", { name: "Reserve a Static Subdomain" })).not.toBeChecked();
    });

    test("renders custom help text", () => {
        renderWithProviders(<ZrokReserveTunnelField helpText="custom reserve help" />);
        expect(screen.getByText("custom reserve help")).toBeInTheDocument();
    });

    test("toggling saves the new value", async () => {
        renderWithProviders(<ZrokReserveTunnelField />, { preloadedState: { config: { zrok_reserve_tunnel: false } } });

        await userEvent.click(screen.getByRole("checkbox", { name: "Reserve a Static Subdomain" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { zrok_reserve_tunnel: true });
    });
});
