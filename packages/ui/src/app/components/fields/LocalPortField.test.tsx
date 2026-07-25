import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// LocalPortField dispatches setConfig through the test store's useAppDispatch, and
// setConfig's reducer calls invoke('set-config'). Stub apiClient so that fires cleanly.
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
import { LocalPortField } from "./LocalPortField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

describe("LocalPortField", () => {
    test("shows the stored port and default help text", () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 4321 } }
        });

        expect(screen.getByRole("spinbutton")).toHaveValue(4321);
        expect(screen.getByText("Enter the local port for the socket server to run on")).toBeInTheDocument();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<LocalPortField helpText="port help" />);
        expect(screen.getByText("port help")).toBeInTheDocument();
    });

    test("saving a valid new port dispatches set-config and shows a success toast", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "5555");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { socket_port: 5555 });
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("rejects a port below the allowed range with a validation error", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "80");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("rejects a port above the allowed range with a validation error", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "70000");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalled();
    });

    test("rejects a port just above the real TCP maximum (65536) instead of the 65635 typo", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "65536");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("accepts the port at the real TCP maximum (65535)", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.type(input, "65535");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { socket_port: 65535 });
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("rejects saving an empty (NaN) port instead of dispatching an invalid config", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.clear(input);
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("Port must be between 1,024 and 65,535")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("rejects saving an unchanged port", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        await userEvent.click(screen.getByRole("button", { name: "Save port" }));

        expect(screen.getByText("You have not changed the port since your last save!")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalled();
    });

    test("editing the port after an error clears the error message", async () => {
        renderWithProviders(<LocalPortField />, {
            preloadedState: { config: { socket_port: 1234 } }
        });

        const input = screen.getByRole("spinbutton");
        await userEvent.click(screen.getByRole("button", { name: "Save port" }));
        expect(screen.getByText(/have not changed the port/i)).toBeInTheDocument();

        await userEvent.type(input, "9");
        expect(screen.queryByText(/have not changed the port/i)).not.toBeInTheDocument();
    });
});
