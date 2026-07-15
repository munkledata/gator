import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// setConfig (dispatched on the singleton store in the confirm handler) fires invoke.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("app/utils/IpcUtils", () => ({
    disableZrok: vi.fn().mockResolvedValue(undefined),
    saveLanUrl: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { disableZrok } from "app/utils/IpcUtils";
import { ZrokDisableField } from "./ZrokDisableField";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
});

describe("ZrokDisableField", () => {
    test("renders the label, disable button, and default help text", () => {
        renderWithProviders(<ZrokDisableField />);

        expect(screen.getByText("Zrok Management")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disable Zrok" })).toBeInTheDocument();
        expect(screen.getByText(/you can disable it using this button/)).toBeInTheDocument();
    });

    test("renders custom help text", () => {
        renderWithProviders(<ZrokDisableField helpText="custom disable help" />);
        expect(screen.getByText("custom disable help")).toBeInTheDocument();
    });

    test("hovering the disable button shows the hint tooltip without triggering anything", async () => {
        renderWithProviders(<ZrokDisableField />);

        await userEvent.hover(screen.getByRole("button", { name: "Disable Zrok" }));

        expect(await screen.findByText("Disable Your Zrok Environment")).toBeInTheDocument();
        expect(disableZrok).not.toHaveBeenCalled();
    });

    test("clicking disable opens the confirmation; confirming disables Zrok", async () => {
        renderWithProviders(<ZrokDisableField />);

        await userEvent.click(screen.getByRole("button", { name: "Disable Zrok" }));
        await screen.findByText(/Are you sure you want to disable Zrok\?/);
        await userEvent.click(screen.getByRole("button", { name: "Yes" }));

        expect(disableZrok).toHaveBeenCalledTimes(1);
    });
});
