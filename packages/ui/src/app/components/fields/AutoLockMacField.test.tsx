import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn().mockResolvedValue({ autoLockMac: true }) }
}));

import { apiClient } from "lib/apiClient";
import { store } from "../../store";
import { setConfig } from "../../slices/ConfigSlice";
import { AutoLockMacField } from "./AutoLockMacField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Lock Mac When Gator Starts";

describe("AutoLockMacField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<AutoLockMacField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "When enabled, Gator asks macOS to lock the server Mac once each time the desktop app starts. " +
            "This saves a startup preference. It does not lock the server Mac now; the next Gator launch asks macOS to lock once."
        );
        expect(screen.getByText(/Gator asks macOS to lock/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<AutoLockMacField />, {
            preloadedState: { config: { auto_lock_mac: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<AutoLockMacField helpText="lock help" />);

        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "lock help This saves a startup preference. It does not lock the server Mac now; " +
            "the next Gator launch asks macOS to lock once."
        );
        expect(screen.getByText(/Gator launch asks macOS to lock/i)).toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via the config endpoint", async () => {
        store.dispatch(setConfig({ name: "auto_lock_mac", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<AutoLockMacField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { auto_lock_mac: true });
    });
});
