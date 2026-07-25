import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// The store singleton + IpcUtils pull in lib/apiClient; stub so nothing hits a socket.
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

// getDevices is the refresh seam; clearDevices is fired by DevicesSlice.clear();
// sendTestNotification backs the "Send Test Notification" menu item.
const { getDevices, clearDevices, sendTestNotification } = vi.hoisted(() => ({
    getDevices: vi.fn(),
    clearDevices: vi.fn(),
    sendTestNotification: vi.fn()
}));
vi.mock("../../utils/IpcUtils", () => ({ getDevices, clearDevices, sendTestNotification }));

import { DevicesLayout } from "./DevicesLayout";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getDevices.mockResolvedValue([]);
    clearDevices.mockResolvedValue(undefined);
    sendTestNotification.mockResolvedValue({ total: 2, sent: 2, failed: 0, configured: true });
});

const makeDevices = () => [
    { id: "device-token-abc", name: "Pixel 7", lastActive: new Date("2024-01-02T03:04:05Z") },
    { id: "device-token-xyz", name: "Galaxy S23", lastActive: new Date("2024-02-03T04:05:06Z") }
];

const withDevices = () => ({ deviceStore: { max: 25, devices: makeDevices() } });

describe("DevicesLayout", () => {
    test("renders a row per registered device", () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(screen.getByText("Galaxy S23")).toBeInTheDocument();
    });

    test("shows the empty state when no devices are registered", () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: { deviceStore: { max: 25, devices: [] } } });

        expect(screen.getByText(/no devices registered/i)).toBeInTheDocument();
    });

    test("Refresh Devices calls the fetch seam and toasts", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        getDevices.mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Refresh Devices"));

        expect(getDevices).toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("Send Test Notification calls the seam and toasts the sent count", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Send Test Notification"));

        expect(sendTestNotification).toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("2 device") })
        );
    });

    test("Send Test Notification error-toasts when no push provider is configured", async () => {
        sendTestNotification.mockResolvedValue({ total: 0, sent: 0, failed: 0, configured: false });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Send Test Notification"));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringMatching(/no push provider/i) })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("Send Test Notification error-toasts (not success) when EVERY device fails", async () => {
        // The honesty-critical branch: total failure must never show a "sent!" toast.
        sendTestNotification.mockResolvedValue({ total: 2, sent: 0, failed: 2, configured: true });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Send Test Notification"));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringMatching(/failed for all/i) })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("Send Test Notification error-toasts when push is configured but no devices are registered", async () => {
        sendTestNotification.mockResolvedValue({ total: 0, sent: 0, failed: 0, configured: true });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Send Test Notification"));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringMatching(/no devices/i) })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("Send Test Notification success-toasts a partial result with the failed count", async () => {
        sendTestNotification.mockResolvedValue({ total: 3, sent: 2, failed: 1, configured: true });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Send Test Notification"));

        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringMatching(/2\/3.*1 failed/i) })
        );
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("Clear Devices confirms then empties the list", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Devices"));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        // clear() dispatches on the test store, so the rows disappear.
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(screen.getByText(/no devices registered/i)).toBeInTheDocument();
        // ...and the backend purge seam must actually fire — the core purpose of Clear Devices.
        expect(clearDevices).toHaveBeenCalled();
    });
});
