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
import { EncryptCommunicationsField } from "./EncryptCommunicationsField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const LABEL = "Encrypt Messages";

describe("EncryptCommunicationsField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<EncryptCommunicationsField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByText(/AES-256-bit algorithm/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<EncryptCommunicationsField />, {
            preloadedState: { config: { encrypt_coms: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<EncryptCommunicationsField helpText="encrypt help" />);

        expect(screen.getByText("encrypt help")).toBeInTheDocument();
        expect(screen.queryByText(/AES-256-bit algorithm/i)).not.toBeInTheDocument();
    });

    test("toggling the checkbox saves the new value via set-config", async () => {
        store.dispatch(setConfig({ name: "encrypt_coms", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<EncryptCommunicationsField />);
        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(invoke).toHaveBeenCalledWith("set-config", { encrypt_coms: true });
    });
});
