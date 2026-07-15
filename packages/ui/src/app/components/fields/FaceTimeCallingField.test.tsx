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
import { FaceTimeCallingField } from "./FaceTimeCallingField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "FaceTime Calling (Experimental)";

describe("FaceTimeCallingField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<FaceTimeCallingField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/incoming FaceTime calls/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<FaceTimeCallingField />, {
            preloadedState: { config: { facetime_calling: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<FaceTimeCallingField helpText="ft help" />);

        expect(screen.getByText("ft help")).toBeInTheDocument();
        expect(screen.queryByText(/incoming FaceTime calls/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "facetime_calling", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<FaceTimeCallingField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { facetime_calling: true });
    });
});
