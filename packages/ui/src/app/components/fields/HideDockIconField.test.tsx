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
import { HideDockIconField } from "./HideDockIconField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Hide Dock Icon";

describe("HideDockIconField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<HideDockIconField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/Hiding the dock icon/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<HideDockIconField />, {
            preloadedState: { config: { hide_dock_icon: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<HideDockIconField helpText="dock help" />);

        expect(screen.getByText("dock help")).toBeInTheDocument();
        expect(screen.queryByText(/Hiding the dock icon/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "hide_dock_icon", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<HideDockIconField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { hide_dock_icon: true });
    });
});
