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
import { StartViaTerminalField } from "./StartViaTerminalField";

afterEach(cleanup);
beforeEach(() => {
    store.dispatch(setConfig({ name: "start_via_terminal", value: false, saveToDb: false }));
    vi.mocked(invoke).mockClear();
});

describe("StartViaTerminalField", () => {
    test("reflects the stored checked state and renders default help text", () => {
        renderWithProviders(<StartViaTerminalField />, { preloadedState: { config: { start_via_terminal: true } } });

        expect(screen.getByRole("checkbox", { name: "Always Start via Terminal" })).toBeChecked();
        expect(screen.getByText(/auto-reload itself in terminal mode/)).toBeInTheDocument();
    });

    test("renders unchecked when the store value is absent", () => {
        renderWithProviders(<StartViaTerminalField />);
        expect(screen.getByRole("checkbox", { name: "Always Start via Terminal" })).not.toBeChecked();
    });

    test("renders custom help text", () => {
        renderWithProviders(<StartViaTerminalField helpText="custom terminal help" />);
        expect(screen.getByText("custom terminal help")).toBeInTheDocument();
    });

    test("toggling saves the new value", async () => {
        renderWithProviders(<StartViaTerminalField />, { preloadedState: { config: { start_via_terminal: false } } });

        await userEvent.click(screen.getByRole("checkbox", { name: "Always Start via Terminal" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { start_via_terminal: true });
    });
});
