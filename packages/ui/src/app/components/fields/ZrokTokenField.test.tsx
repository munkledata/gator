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
import { ZrokTokenField } from "./ZrokTokenField";

afterEach(cleanup);
beforeEach(() => {
    vi.mocked(invoke).mockClear();
    vi.mocked(showSuccessToast).mockClear();
});

const withToken = (zrok_token: string) => ({ preloadedState: { config: { zrok_token } } });

// Like ZrokReservedNameField, the input id is 'password' and doesn't match the label's
// htmlFor='zrok_key', so query by role.
describe("ZrokTokenField", () => {
    test("renders label, default help text, and the stored token (hidden by default)", () => {
        renderWithProviders(<ZrokTokenField />, withToken("abc123"));

        expect(screen.getByText("Zrok Token (Required)")).toBeInTheDocument();
        expect(screen.getByText(/A Zrok Token is required to use the Zrok proxy service/)).toBeInTheDocument();
        // password inputs are excluded from the textbox role, so query by display value.
        expect(screen.getByDisplayValue("abc123")).toHaveAttribute("type", "password");
    });

    test("renders custom help text", () => {
        renderWithProviders(<ZrokTokenField helpText="custom token help" />, withToken("abc123"));
        expect(screen.getByText("custom token help")).toBeInTheDocument();
    });

    test("view button toggles the token between password and text", async () => {
        renderWithProviders(<ZrokTokenField />, withToken("abc123"));
        const input = screen.getByDisplayValue("abc123");

        expect(input).toHaveAttribute("type", "password");
        await userEvent.click(screen.getByRole("button", { name: "View Zrok token" }));
        expect(input).toHaveAttribute("type", "text");
    });

    test("rejects a token containing a space", async () => {
        renderWithProviders(<ZrokTokenField />, withToken("has token"));

        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(
            screen.getByText("Invalid Zrok Token! Please check that you have copied it correctly.")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("rejects an empty token", async () => {
        renderWithProviders(<ZrokTokenField />, withToken(""));

        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(
            screen.getByText("An Zrok Token is required to use the Zrok proxy service!")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("saves a valid, trimmed token and toasts", async () => {
        renderWithProviders(<ZrokTokenField />, withToken(""));
        // Toggle to text so we can drive the input via display value.
        await userEvent.click(screen.getByRole("button", { name: "View Zrok token" }));
        const input = screen.getByRole("textbox");

        await userEvent.type(input, "  validtoken  ");
        await userEvent.click(screen.getByRole("button", { name: "Save Zrok token" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { zrok_token: "validtoken" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("Successfully saved new Zrok Token") })
        );
    });
});
