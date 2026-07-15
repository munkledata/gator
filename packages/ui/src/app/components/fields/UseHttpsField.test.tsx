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
import { UseHttpsField } from "./UseHttpsField";

afterEach(cleanup);
beforeEach(() => {
    store.dispatch(setConfig({ name: "use_custom_certificate", value: false, saveToDb: false }));
    vi.mocked(invoke).mockClear();
});

describe("UseHttpsField", () => {
    test("reflects the stored checked state and renders default help text", () => {
        renderWithProviders(<UseHttpsField />, { preloadedState: { config: { use_custom_certificate: true } } });

        expect(screen.getByRole("checkbox", { name: "Use Custom Certificate" })).toBeChecked();
        expect(screen.getByText(/self-signed certificate/)).toBeInTheDocument();
    });

    test("renders unchecked when the store value is absent", () => {
        renderWithProviders(<UseHttpsField />);
        expect(screen.getByRole("checkbox", { name: "Use Custom Certificate" })).not.toBeChecked();
    });

    test("renders custom help text", () => {
        renderWithProviders(<UseHttpsField helpText="custom https help" />);
        expect(screen.getByText("custom https help")).toBeInTheDocument();
    });

    test("toggling saves the new value", async () => {
        renderWithProviders(<UseHttpsField />, { preloadedState: { config: { use_custom_certificate: false } } });

        await userEvent.click(screen.getByRole("checkbox", { name: "Use Custom Certificate" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { use_custom_certificate: true });
    });
});
