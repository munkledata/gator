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

// getDevices is the refresh seam; clearDevices is fired by DevicesSlice.clear().
const { getDevices, clearDevices } = vi.hoisted(() => ({
    getDevices: vi.fn(),
    clearDevices: vi.fn()
}));
vi.mock("../../utils/IpcUtils", () => ({ getDevices, clearDevices }));

import { DevicesLayout } from "./DevicesLayout";
import { showSuccessToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getDevices.mockResolvedValue([]);
    clearDevices.mockResolvedValue(undefined);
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

    test("Clear Devices confirms then empties the list", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Devices"));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        // clear() dispatches on the test store, so the rows disappear.
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(screen.getByText(/no devices registered/i)).toBeInTheDocument();
    });
});
