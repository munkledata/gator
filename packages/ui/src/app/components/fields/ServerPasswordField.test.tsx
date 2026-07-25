import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// setConfig's reducer fires invoke('set-config', ...) via lib/apiClient — mock it so
// asserting on invoke is how we verify a field actually saved.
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
import { ServerPasswordField } from "./ServerPasswordField";

afterEach(cleanup);
beforeEach(() => {
    vi.mocked(invoke).mockClear();
    vi.mocked(showSuccessToast).mockClear();
});

const withPassword = (password: string) => ({ preloadedState: { config: { password } } });

describe("ServerPasswordField", () => {
    test("renders the label and default help text, seeded from the store password", () => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));

        expect(screen.getByText("Server Password")).toBeInTheDocument();
        expect(
            screen.getByText("Enter a password to use for clients to authenticate with the server")
        ).toBeInTheDocument();
        expect(screen.getByLabelText("Server Password")).toHaveValue("secretpw1");
    });

    test("renders custom help text when provided", () => {
        renderWithProviders(<ServerPasswordField helpText="my custom help" />, withPassword("secretpw1"));
        expect(screen.getByText("my custom help")).toBeInTheDocument();
    });

    test("errorOnEmpty shows a prompt error when the stored password is empty", () => {
        renderWithProviders(<ServerPasswordField errorOnEmpty />, withPassword(""));
        expect(screen.getByText("Enter a password, then click the save button")).toBeInTheDocument();
    });

    test("view-password button toggles the input between password and text", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));
        const input = screen.getByLabelText("Server Password");

        expect(input).toHaveAttribute("type", "password");
        await userEvent.click(screen.getByRole("button", { name: "View password" }));
        expect(input).toHaveAttribute("type", "text");
    });

    test.each([
        ["too short", "short", "Your password must be at least 8 characters!"],
    ])("rejects an invalid password (%s) and does not save", async (_label, value, message) => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));
        const input = screen.getByLabelText("Server Password");

        await userEvent.clear(input);
        await userEvent.type(input, value);
        await userEvent.click(screen.getByRole("button", { name: "Save password" }));

        expect(screen.getByText(message)).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("rejects an unchanged password", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));

        await userEvent.click(screen.getByRole("button", { name: "Save password" }));

        expect(
            screen.getByText("You have not changed the password since your last save!")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("saves a valid new password and toasts", async () => {
        // Start in the errorOnEmpty state. Note: typing (onChange) clears the prompt on the
        // first keystroke, so by save-click time no error remains; the dedicated
        // "typing clears an existing validation error" test covers the clear branch.
        renderWithProviders(<ServerPasswordField errorOnEmpty />, withPassword(""));
        const input = screen.getByLabelText("Server Password");

        await userEvent.type(input, "brandnewpw");
        await userEvent.click(screen.getByRole("button", { name: "Save password" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { password: "brandnewpw" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Successfully saved new password!" })
        );
        expect(
            screen.queryByText("Enter a password, then click the save button")
        ).not.toBeInTheDocument();
    });

    test("typing clears an existing validation error", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));
        const input = screen.getByLabelText("Server Password");

        await userEvent.click(screen.getByRole("button", { name: "Save password" }));
        expect(
            screen.getByText("You have not changed the password since your last save!")
        ).toBeInTheDocument();

        await userEvent.type(input, "x");
        expect(
            screen.queryByText("You have not changed the password since your last save!")
        ).not.toBeInTheDocument();
    });
});
