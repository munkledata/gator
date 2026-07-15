import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// onCheckboxToggle dispatches through the singleton app store, whose setConfig reducer
// fires invoke('set-config', ...). Mock lib/apiClient so we can assert the save.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { invoke } from "lib/apiClient";
import { store } from "../../store";
import { setConfig } from "../../slices/ConfigSlice";
import { StartMinimizedField } from "./StartMinimizedField";

afterEach(cleanup);
beforeEach(() => {
    // Seed the singleton store (saveToDb:false skips invoke) so onCheckboxToggle's
    // "key exists in config" guard passes; then clear the mock for a clean assertion.
    store.dispatch(setConfig({ name: "start_minimized", value: false, saveToDb: false }));
    vi.mocked(invoke).mockClear();
});

describe("StartMinimizedField", () => {
    test("reflects the stored checked state and renders default help text", () => {
        renderWithProviders(<StartMinimizedField />, { preloadedState: { config: { start_minimized: true } } });

        expect(screen.getByRole("checkbox", { name: "Start Minimized" })).toBeChecked();
        expect(screen.getByText(/will be minimized after starting up/)).toBeInTheDocument();
    });

    test("renders unchecked when the store value is false/absent", () => {
        renderWithProviders(<StartMinimizedField />);
        expect(screen.getByRole("checkbox", { name: "Start Minimized" })).not.toBeChecked();
    });

    test("renders custom help text", () => {
        renderWithProviders(<StartMinimizedField helpText="custom minimized help" />);
        expect(screen.getByText("custom minimized help")).toBeInTheDocument();
    });

    test("toggling saves the new value", async () => {
        renderWithProviders(<StartMinimizedField />, { preloadedState: { config: { start_minimized: false } } });

        await userEvent.click(screen.getByRole("checkbox", { name: "Start Minimized" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { start_minimized: true });
    });
});
