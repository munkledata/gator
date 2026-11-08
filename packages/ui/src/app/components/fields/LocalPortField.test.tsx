import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { renderWithProviders, screen, userEvent, fireEvent, waitFor, cleanup } from "../../../test/testUtils";

// The shared test store includes the production config persistence listener. Only
// stub its transport boundary so these tests exercise pending/confirm/rollback state.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { apiClient } from "lib/apiClient";
import { showSuccessToast } from "../../utils/ToastUtils";
import { LocalPortField } from "./LocalPortField";

const mockRequest = vi.mocked(apiClient.request);

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    mockRequest.mockReset();
});

const confirmedPort = (socketPort: number) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    socketPort
});

const configWriteCalls = () =>
    mockRequest.mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config");

describe("LocalPortField", () => {
    test("shows the stored port and default help text", () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 4321 } }
        });

        expect(screen.getByRole("spinbutton", { name: "Local Port" })).toHaveValue(4321);
        expect(screen.getByRole("spinbutton", { name: "Local Port" })).toHaveAccessibleDescription(
            "Enter the local port for the socket server to run on"
        );
        expect(screen.getByText("Enter the local port for the socket server to run on")).toBeInTheDocument();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<LocalPortField helpText="port help" />);
        expect(screen.getByText("port help")).toBeInTheDocument();
        expect(screen.getByRole("spinbutton", { name: "Local Port" })).toHaveAccessibleDescription("port help");
    });

    test("shows success only after this save receives authoritative confirmation", async () => {
        const write = deferred<Record<string, unknown>>();
        mockRequest.mockReturnValueOnce(write.promise);
        const { store } = renderWithProviders(<LocalPortField />, {
            preloadedState: {
                config: { socketPort: 1234 },
                configMutations: { socketPort: { status: "confirmed", error: null } }
            }
        });

        const form = screen.getByRole("form", { name: "Local Port setting" });
        const input = screen.getByRole("spinbutton", { name: "Local Port" });
        const saveButton = screen.getByRole("button", { name: "Save port" });
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(saveButton);

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { socketPort: 5555 });
        expect(form).toHaveAttribute("aria-busy", "true");
        expect(input).toHaveAttribute("readonly");
        expect(saveButton).toBeDisabled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        // Even a programmatic duplicate submission cannot enqueue a second write.
        fireEvent.submit(form);
        expect(apiClient.request).toHaveBeenCalledTimes(1);

        write.resolve(confirmedPort(5555));

        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
        expect(store.getState().config.socketPort).toBe(5555);
        expect(store.getState().configMutations.socketPort?.status).toBe("confirmed");
        expect(showSuccessToast).toHaveBeenCalledWith({
            id: "settings",
            duration: 4000,
            description: "Saved the new port. Restart Gator to use it."
        });
        expect(showSuccessToast).not.toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringMatching(/Restarting/i) })
        );
        await waitFor(() => expect(form).toHaveAttribute("aria-busy", "false"));
        expect(input).not.toHaveAttribute("readonly");
        expect(saveButton).toBeEnabled();
    });

    test("stays read-only after a remount while its save is pending", async () => {
        const write = deferred<Record<string, unknown>>();
        mockRequest.mockReturnValueOnce(write.promise);
        const first = renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });
        const input = screen.getByRole("spinbutton", { name: "Local Port" });
        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));
        first.unmount();

        renderWithProviders(<LocalPortField />, { store: first.store });
        expect(screen.getByRole("spinbutton", { name: "Local Port" })).toHaveAttribute("readonly");
        expect(screen.getByRole("button", { name: "Save port" })).toBeDisabled();

        write.resolve(confirmedPort(5555));
        await waitFor(() => expect(screen.getByRole("button", { name: "Save port" })).toBeEnabled());
        expect(configWriteCalls()).toHaveLength(1);
    });

    test("saves a valid new port when Enter is pressed in the field", async () => {
        mockRequest.mockResolvedValueOnce(confirmedPort(5555));
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton", { name: "Local Port" });
        await userEvent.clear(input);
        await userEvent.type(input, "5555{Enter}");

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { socketPort: 5555 });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("does not report success when the server shows another port after this save", async () => {
        const write = deferred<Record<string, unknown>>();
        // The config read back after each save. Another save had set port 6666 meanwhile.
        let savedPort = 6666;
        let revision = 1;
        mockRequest.mockImplementation((method, path) => {
            if (method === "POST" && path === "/api/v1/admin/config") return write.promise;
            revision += 1;
            return Promise.resolve({
                authority: { generation: "11111111-1111-4111-8111-111111111111", revision },
                config: confirmedPort(savedPort)
            });
        });
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const form = screen.getByRole("form", { name: "Local Port setting" });
        const input = screen.getByRole("spinbutton", { name: "Local Port" });
        const saveButton = screen.getByRole("button", { name: "Save port" });
        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(saveButton);

        write.resolve(confirmedPort(6666));

        await waitFor(() => expect(input).toHaveValue(6666));
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(form).toHaveAttribute("aria-busy", "false");
        expect(input).not.toHaveAttribute("readonly");
        expect(saveButton).toBeEnabled();

        savedPort = 5555;
        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(saveButton);

        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(configWriteCalls()[1]).toEqual(["POST", "/api/v1/admin/config", { socketPort: 5555 }]);
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("shows a fixed failure, restores focus and value, and permits retry after rejection", async () => {
        let configWriteCount = 0;
        mockRequest.mockImplementation((method, path) => {
            if (method === "POST" && path === "/api/v1/admin/config") {
                configWriteCount += 1;
                return configWriteCount === 1
                    ? Promise.reject(new Error("password=must-never-be-rendered"))
                    : Promise.resolve(confirmedPort(5555));
            }
            return Promise.reject(new Error("config recovery read unavailable in this fixture"));
        });
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton", { name: "Local Port" });
        const saveButton = screen.getByRole("button", { name: "Save port" });
        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(saveButton);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("The setting could not be confirmed. The previous confirmed value is shown.");
        expect(alert).not.toHaveTextContent("must-never-be-rendered");
        await waitFor(() => expect(input).toHaveValue(1234));
        expect(input).toHaveFocus();
        expect(input).not.toHaveAttribute("readonly");
        expect(saveButton).toBeEnabled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(saveButton);

        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
        expect(configWriteCalls()).toHaveLength(2);
    });

    test("rejects a port below the allowed range with a validation error", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "80");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByRole("alert")).toHaveTextContent("Port must be between 1,024 and 65,535");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(input).toHaveFocus();
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAccessibleDescription("Port must be between 1,024 and 65,535");
        expect(apiClient.request).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("refuses 1023 and saves 1024, the lowest local port a normal user may listen on", async () => {
        mockRequest.mockResolvedValueOnce(confirmedPort(1024));
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "1023");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));
        expect(screen.getByRole("alert")).toHaveTextContent("Port must be between 1,024 and 65,535");
        expect(apiClient.request).not.toHaveBeenCalled();

        await userEvent.clear(input);
        await userEvent.type(input, "1024");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { socketPort: 1024 });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("shows a lower port that an older build stored", () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 80 } }
        });

        expect(screen.getByRole("spinbutton", { name: "Local Port" })).toHaveValue(80);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("rejects a port above the allowed range with a validation error", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "70000");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("rejects a port just above the real TCP maximum (65536) instead of the 65635 typo", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "65536");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(apiClient.request).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("accepts the port at the real TCP maximum (65535)", async () => {
        mockRequest.mockResolvedValueOnce(confirmedPort(65535));
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "65535");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { socketPort: 65535 });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("rejects saving an empty (NaN) port instead of dispatching an invalid config", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(apiClient.request).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("rejects saving an unchanged port", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("You have not changed the port since your last save!")).toBeInTheDocument();
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("editing the port after an error clears the error message", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socketPort: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));
        expect(screen.getByText(/have not changed the port/i)).toBeInTheDocument();

        await userEvent.type(input, "9");
        expect(screen.queryByText(/have not changed the port/i)).not.toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(input).not.toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAccessibleDescription("Enter the local port for the socket server to run on");
    });
});
