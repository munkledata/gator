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
import { DockBadgeField } from "./DockBadgeField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Show Dock Badge (Notifications)";

describe("DockBadgeField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<DockBadgeField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/hide the notifications badge/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<DockBadgeField />, {
            preloadedState: { config: { dock_badge: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<DockBadgeField helpText="badge help" />);

        expect(screen.getByText("badge help")).toBeInTheDocument();
        expect(screen.queryByText(/hide the notifications badge/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "dock_badge", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<DockBadgeField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { dock_badge: true });
    });
});
