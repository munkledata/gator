import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// The store singleton + IpcUtils pull in lib/apiClient; stub so nothing hits a socket.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

// LogsSlice.clear() and the layout both toast; stub to assert without a provider.
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

// The restart/open/copy seams (and the clearDevices/getDevices that the store slices reach).
vi.mock("../../utils/IpcUtils", () => ({
    restartServices: vi.fn(),
    fullRestart: vi.fn(),
    restartViaTerminal: vi.fn(),
    openLogLocation: vi.fn(),
    openAppLocation: vi.fn(),
    getBinaryPath: vi.fn().mockResolvedValue("/path/to/binary"),
    clearEventCache: vi.fn(),
    clearDevices: vi.fn().mockResolvedValue(undefined),
    getDevices: vi.fn().mockResolvedValue([])
}));

import { LogsLayout } from "./LogsLayout";
import { restartServices } from "../../utils/IpcUtils";
import { showSuccessToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const makeLogs = () => [
    { id: "1", message: "Server started", type: "info", timestamp: new Date("2024-01-01T00:00:00Z") },
    { id: "2", message: "A debug detail", type: "debug", timestamp: new Date("2024-01-01T00:01:00Z") },
    { id: "3", message: "[Messages] [std] chatty line", type: "info", timestamp: new Date("2024-01-01T00:02:00Z") }
];

const preloaded = (over: Record<string, unknown> = {}) => ({
    logStore: { max: 100, logs: makeLogs(), debug: false, messagesAppLogs: false, ...over }
});

describe("LogsLayout", () => {
    test("renders info logs but hides debug and Messages-app logs by default", () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        expect(screen.getByText("Server started")).toBeInTheDocument();
        expect(screen.queryByText("A debug detail")).not.toBeInTheDocument();
        expect(screen.queryByText("[Messages] [std] chatty line")).not.toBeInTheDocument();
    });

    test("toggling Show Debug Logs reveals debug entries", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("checkbox", { name: "Show Debug Logs" }));

        expect(screen.getByText("A debug detail")).toBeInTheDocument();
    });

    test("toggling Show Messages App Logs reveals Messages-app entries", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("checkbox", { name: "Show Messages App Logs" }));

        expect(screen.getByText("[Messages] [std] chatty line")).toBeInTheDocument();
    });

    test("Clear Logs dispatches through the store singleton and toasts", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Logs"));

        // clearLogs() runs on the app store singleton; its reducer fires the success toast.
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("Restart Services confirms then calls the restart seam", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Restart Services"));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(restartServices).toHaveBeenCalled();
    });
});
