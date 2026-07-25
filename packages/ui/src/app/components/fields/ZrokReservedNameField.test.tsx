import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { showSuccessToast } from "../../utils/ToastUtils";
import { ZrokReservedNameField } from "./ZrokReservedNameField";

afterEach(cleanup);
beforeEach(() => {
    vi.mocked(invoke).mockClear();
    vi.mocked(showSuccessToast).mockClear();
});

const withName = (zrok_reserved_name: string) => ({ preloadedState: { config: { zrok_reserved_name } } });

// NOTE: the input's id is 'password' while the label's htmlFor is 'zrok_reserved_name',
// so getByLabelText can't associate them — query by role instead. See reported bug.
describe("ZrokReservedNameField", () => {
    test("renders label, default help text, and the stored value", () => {
        renderWithProviders(<ZrokReservedNameField />, withName("myname"));

        expect(screen.getByText("Reserved Subdomain (Optional)")).toBeInTheDocument();
        expect(screen.getByText(/Enter a name to reserve for your Zrok tunnel/)).toBeInTheDocument();
        expect(screen.getByRole("textbox")).toHaveValue("myname");
    });

    test("renders custom help text", () => {
        renderWithProviders(<ZrokReservedNameField helpText="custom name help" />, withName(""));
        expect(screen.getByText("custom name help")).toBeInTheDocument();
    });

    test("rejects an unchanged name", async () => {
        renderWithProviders(<ZrokReservedNameField />, withName("myname"));

        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(screen.getByText("You have not changed the name since your last save!")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("rejects a name with illegal characters", async () => {
        renderWithProviders(<ZrokReservedNameField />, withName(""));

        await userEvent.type(screen.getByRole("textbox"), "bad name!");
        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(
            screen.getByText("Invalid Zrok Tunnel Name! Only lowercase alpha-numeric characters are allowed.")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("rejects a name with uppercase letters (lowercase-only)", async () => {
        renderWithProviders(<ZrokReservedNameField />, withName(""));

        await userEvent.type(screen.getByRole("textbox"), "MyName");
        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(
            screen.getByText("Invalid Zrok Tunnel Name! Only lowercase alpha-numeric characters are allowed.")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("saves a valid, trimmed name and toasts", async () => {
        renderWithProviders(<ZrokReservedNameField />, withName(""));

        await userEvent.type(screen.getByRole("textbox"), "  my-tunnel_1  ");
        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { zrok_reserved_name: "my-tunnel_1" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("Successfully saved new Zrok Reserved Name") })
        );
    });

    test("typing clears an existing validation error", async () => {
        renderWithProviders(<ZrokReservedNameField />, withName("myname"));

        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));
        expect(screen.getByText("You have not changed the name since your last save!")).toBeInTheDocument();

        await userEvent.type(screen.getByRole("textbox"), "x");
        expect(
            screen.queryByText("You have not changed the name since your last save!")
        ).not.toBeInTheDocument();
    });
});
