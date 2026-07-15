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
import { OpenFindMyOnStartupField } from "./OpenFindMyOnStartupField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Open FindMy App on Startup";

describe("OpenFindMyOnStartupField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<OpenFindMyOnStartupField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/open, then hide the FindMy app/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<OpenFindMyOnStartupField helpText="findmy help" />);

        expect(screen.getByText("findmy help")).toBeInTheDocument();
        expect(screen.queryByText(/open, then hide the FindMy app/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "open_findmy_on_startup", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<OpenFindMyOnStartupField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { open_findmy_on_startup: true });
    });
});
