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
import { AutoLockMacField } from "./AutoLockMacField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Automatically Lock Mac After Login";

describe("AutoLockMacField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<AutoLockMacField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/Gator Server detects/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<AutoLockMacField />, {
            preloadedState: { config: { auto_lock_mac: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<AutoLockMacField helpText="lock help" />);

        expect(screen.getByText("lock help")).toBeInTheDocument();
        expect(screen.queryByText(/Gator Server detects/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "auto_lock_mac", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<AutoLockMacField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { auto_lock_mac: true });
    });
});
