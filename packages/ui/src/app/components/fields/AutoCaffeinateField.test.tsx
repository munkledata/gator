import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// ConfigSlice + the app store singleton both import lib/apiClient; loading either
// (the store singleton is pulled in via ConfigActions.onCheckboxToggle) fires real
// socket code unless we stub it. invoke() is also how a saved config is verified.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { invoke } from "lib/apiClient";
import { store } from "../../store";
import { setConfig } from "../../slices/ConfigSlice";
import { AutoCaffeinateField } from "./AutoCaffeinateField";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

describe("AutoCaffeinateField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<AutoCaffeinateField />);

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).not.toBeChecked();
        expect(screen.getByText(/will not fall asleep/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { auto_caffeinate: true } }
        });

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<AutoCaffeinateField helpText="my custom help" />);

        expect(screen.getByText("my custom help")).toBeInTheDocument();
        expect(screen.queryByText(/will not fall asleep/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        // onCheckboxToggle reads the app store singleton, so seed the key there.
        store.dispatch(setConfig({ name: "auto_caffeinate", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<AutoCaffeinateField />);
        await userEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { auto_caffeinate: true });
    });
});
