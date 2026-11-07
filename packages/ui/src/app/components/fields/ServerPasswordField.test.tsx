import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { act, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

// The persistence listener posts config updates through the typed admin route.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    // The confirmed response is sanitized; password is intentionally omitted from it.
    apiClient: { request: vi.fn().mockResolvedValue(SANITIZED_CONFIG_FIXTURE) }
}));
vi.mock("lib/adminContractClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/adminContractClient")>();
    return {
        ...actual,
        adminContractClient: {
            ...actual.adminContractClient,
            getConfigSnapshot: vi.fn().mockRejectedValue(new Error("config authority unavailable"))
        }
    };
});
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { apiClient } from "lib/apiClient";
import { showSuccessToast } from "../../utils/ToastUtils";
import { setConfig } from "../../slices/ConfigSlice";
import { ServerPasswordField } from "./ServerPasswordField";

const CONFIRMED_PASSWORD_CONFIG = { ...SANITIZED_CONFIG_FIXTURE, passwordConfigured: true };

afterEach(cleanup);
beforeEach(() => {
    vi.mocked(apiClient.request).mockClear();
    vi.mocked(showSuccessToast).mockClear();
});

const withPassword = (password: string) => ({ preloadedState: { config: { password } } });
const EXISTING_PASSWORD = "existing-password";

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

describe("ServerPasswordField", () => {
    test("renders the label and default help text, seeded from the store password", () => {
        renderWithProviders(<ServerPasswordField />, withPassword(EXISTING_PASSWORD));

        expect(screen.getByText("Server Password")).toBeInTheDocument();
        expect(
            screen.getByText("Use at least 15 characters; a long generated password or passphrase is best.")
        ).toBeInTheDocument();
        expect(screen.getByLabelText("Server Password")).toHaveValue(EXISTING_PASSWORD);
    });

    test("renders custom help text when provided", () => {
        renderWithProviders(<ServerPasswordField helpText="my custom help" />, withPassword(EXISTING_PASSWORD));
        expect(screen.getByText("my custom help")).toBeInTheDocument();
    });

    test("errorOnEmpty shows a prompt error when the stored password is empty", () => {
        renderWithProviders(<ServerPasswordField errorOnEmpty />, withPassword(""));
        const input = screen.getByLabelText("Server Password");
        const guidance = screen.getByRole("alert");
        expect(guidance).toHaveTextContent("Enter a password, then select Save password");
        expect(guidance).not.toHaveTextContent(/click/i);
        expect(screen.getByRole("button", { name: "Save password" })).toBeInTheDocument();
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAccessibleDescription("Enter a password, then select Save password");
    });

    test("the credential-free configured flag suppresses the empty-password warning", () => {
        renderWithProviders(<ServerPasswordField errorOnEmpty />, {
            preloadedState: { config: { passwordConfigured: true } }
        });

        expect(screen.queryByText("Enter a password, then select Save password")).not.toBeInTheDocument();
    });

    test("view-password button toggles the input between password and text", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword("secretpw1"));
        const input = screen.getByLabelText("Server Password");

        expect(input).toHaveAttribute("type", "password");
        await userEvent.click(screen.getByRole("button", { name: "Show password" }));
        expect(input).toHaveAttribute("type", "text");
        expect(screen.getByRole("button", { name: "Hide password" })).toBeInTheDocument();
    });

    test("generates a high-entropy password locally without saving it automatically", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword(""));

        await userEvent.click(screen.getByRole("button", { name: "Generate secure password" }));

        const input = screen.getByLabelText<HTMLInputElement>("Server Password");
        expect(input.value).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(input).toHaveFocus();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("pre-populates a confirmed unconfigured server with a masked generated password without saving", async () => {
        renderWithProviders(<ServerPasswordField errorOnEmpty />, {
            preloadedState: { config: { passwordConfigured: false } }
        });

        const input = screen.getByLabelText<HTMLInputElement>("Server Password");
        await waitFor(() => expect(input.value).toMatch(/^[A-Za-z0-9_-]{32}$/));
        expect(input).toHaveAttribute("type", "password");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("does not generate over a configured server or a draft typed before configuration loads", async () => {
        const configured = renderWithProviders(<ServerPasswordField />, {
            preloadedState: { config: { passwordConfigured: true } }
        });
        expect(screen.getByLabelText("Server Password")).toHaveValue("");
        configured.unmount();

        const { store } = renderWithProviders(<ServerPasswordField />);
        const input = screen.getByLabelText("Server Password");
        await userEvent.type(input, "owner-written-password");
        act(() => {
            store.dispatch(setConfig({ name: "passwordConfigured", value: false, saveToDb: false }));
        });

        expect(input).toHaveValue("owner-written-password");
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test.each([
        ["too short", "short", "The server password must contain at least 15 characters."],
        [
            "reserved device credential",
            `bbd_device_v1_${"A".repeat(43)}`,
            "The server password cannot use the reserved paired-device credential format."
        ]
    ])("rejects an invalid password (%s) and does not save", async (_label, value, message) => {
        renderWithProviders(<ServerPasswordField />, withPassword(EXISTING_PASSWORD));
        const input = screen.getByLabelText("Server Password");

        await userEvent.clear(input);
        await userEvent.type(input, value);
        await userEvent.click(screen.getByRole("button", { name: "Save password" }));

        expect(screen.getByRole("alert")).toHaveTextContent(message);
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAccessibleDescription(message);
        expect(input).toHaveFocus();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("rejects an unchanged password", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword(EXISTING_PASSWORD));

        await userEvent.click(screen.getByRole("button", { name: "Save password" }));

        expect(screen.getByText("You have not changed the password since your last save!")).toBeInTheDocument();
        expect(screen.getByLabelText("Server Password")).toHaveFocus();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("server password save preserves focus through pending, failure, and recovery", async () => {
        const rawFailure = "PASSWORD_WRITE_CANARY /Users/alice/config.db token=private";
        const failedWrite = deferred<unknown>();
        const successfulWrite = deferred<unknown>();
        vi.mocked(apiClient.request)
            .mockReturnValueOnce(failedWrite.promise)
            .mockReturnValueOnce(successfulWrite.promise);
        const { store } = renderWithProviders(
            <>
                <button type="button">Outside focus target</button>
                <ServerPasswordField errorOnEmpty />
            </>,
            withPassword("")
        );
        const input = screen.getByLabelText("Server Password");
        const form = screen.getByRole("form", { name: "Server password" });
        const outside = screen.getByRole("button", { name: "Outside focus target" });

        await userEvent.type(input, "brand-new-password");
        const save = screen.getByRole("button", { name: "Save password" });
        const inputFocus = vi.spyOn(input, "focus");
        save.focus();
        act(() => {
            save.click();
            save.click();
        });

        expect(input).toHaveFocus();
        expect(inputFocus).toHaveBeenCalled();
        expect(form).toHaveAttribute("aria-busy", "true");
        expect(save).toBeDisabled();
        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", {
                password: "brand-new-password"
            })
        );

        outside.focus();
        expect(outside).toHaveFocus();
        await act(async () => {
            failedWrite.reject(new Error(rawFailure));
            await failedWrite.promise.catch(() => undefined);
        });

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("The setting could not be confirmed");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(input).toHaveValue("brand-new-password");
        expect(input).toHaveFocus();
        expect(form).toHaveAttribute("aria-busy", "false");
        expect(store.getState().config).not.toHaveProperty("password");
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(save);
        expect(input).toHaveFocus();
        expect(form).toHaveAttribute("aria-busy", "true");
        expect(save).toBeDisabled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        outside.focus();
        await act(async () => {
            successfulWrite.resolve(CONFIRMED_PASSWORD_CONFIG);
            await successfulWrite.promise;
        });

        await waitFor(() => expect(input).toHaveValue(""));
        expect(outside).toHaveFocus();
        expect(form).toHaveAttribute("aria-busy", "false");
        expect(apiClient.request).toHaveBeenCalledTimes(2);
        expect(store.getState().config).not.toHaveProperty("password");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.queryByText("Enter a password, then select Save password")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "settings",
            description: "Successfully saved new password!"
        });
    });

    test("stays busy and read-only after a remount while its save is pending", async () => {
        const write = deferred<unknown>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const first = renderWithProviders(<ServerPasswordField />, withPassword(""));
        await userEvent.type(screen.getByLabelText("Server Password"), "brand-new-password");
        await userEvent.click(screen.getByRole("button", { name: "Save password" }));
        first.unmount();

        renderWithProviders(<ServerPasswordField />, { store: first.store });
        const input = screen.getByLabelText("Server Password");
        expect(input).toHaveAttribute("readonly");
        expect(screen.getByRole("button", { name: "Save password" })).toBeDisabled();
        expect(screen.getByRole("form", { name: "Server password" })).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            write.resolve(CONFIRMED_PASSWORD_CONFIG);
            await write.promise;
        });
        await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
        expect(first.store.getState().configMutations.password?.status).toBe("confirmed");
    });

    test("typing clears an existing validation error", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword(EXISTING_PASSWORD));
        const input = screen.getByLabelText("Server Password");

        await userEvent.click(screen.getByRole("button", { name: "Save password" }));
        expect(screen.getByText("You have not changed the password since your last save!")).toBeInTheDocument();

        await userEvent.type(input, "x");
        expect(screen.queryByText("You have not changed the password since your last save!")).not.toBeInTheDocument();
    });

    test("submits from the password field with Enter and focuses an invalid value", async () => {
        renderWithProviders(<ServerPasswordField />, withPassword(EXISTING_PASSWORD));
        const input = screen.getByLabelText("Server Password");

        await userEvent.clear(input);
        await userEvent.type(input, "short{Enter}");

        expect(screen.getByRole("alert")).toHaveTextContent("The server password must contain at least 15 characters.");
        expect(input).toHaveFocus();
        expect(apiClient.request).not.toHaveBeenCalled();
    });
});
