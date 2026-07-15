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
import { AutoStartMethodField } from "./AutoStartMethodField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

describe("AutoStartMethodField", () => {
    test("renders both options and the default help text", () => {
        renderWithProviders(<AutoStartMethodField />);

        expect(screen.getByRole("option", { name: "Do Not Auto Start" })).toBeInTheDocument();
        expect(screen.getByRole("option", { name: "Start on Login" })).toBeInTheDocument();
        expect(screen.getByText(/automatically start when you log in/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as the selected option", () => {
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { auto_start_method: "login-item" } }
        });

        expect(screen.getByRole("combobox")).toHaveValue("login-item");
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<AutoStartMethodField helpText="start help" />);

        expect(screen.getByText("start help")).toBeInTheDocument();
        expect(screen.queryByText(/automatically start when you log in/i)).not.toBeInTheDocument();
    });

    test("choosing an option saves it via set-config", async () => {
        // onSelectChange reads the app store singleton, so seed the key there first.
        store.dispatch(setConfig({ name: "auto_start_method", value: "unset", saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { auto_start_method: "unset" } }
        });
        await userEvent.selectOptions(screen.getByRole("combobox"), "login-item");

        expect(invoke).toHaveBeenCalledWith("set-config", { auto_start_method: "login-item" });
    });
});
