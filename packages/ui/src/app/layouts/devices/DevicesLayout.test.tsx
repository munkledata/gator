import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import {
    act,
    fireEvent,
    makeStore,
    renderWithProviders,
    screen,
    userEvent,
    cleanup,
    waitFor
} from "../../../test/testUtils";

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
const { getDevices, clearDevices, removeDevice, sendTestNotification, getDeviceCredentials } = vi.hoisted(() => ({
    getDevices: vi.fn(),
    getDeviceCredentials: vi.fn(),
    clearDevices: vi.fn(),
    removeDevice: vi.fn(),
    sendTestNotification: vi.fn()
}));
vi.mock("../../utils/IpcUtils", () => ({ getDevices, clearDevices, removeDevice, sendTestNotification, getDeviceCredentials }));

import { DevicesLayout } from "./DevicesLayout";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getDevices.mockResolvedValue(makeDevices());
    getDeviceCredentials.mockResolvedValue([]);
    clearDevices.mockResolvedValue({ removed: 2 });
    removeDevice.mockImplementation(async (id: string) => ({ removed: id }));
    sendTestNotification.mockResolvedValue({ total: 2, sent: 2, failed: 0, configured: true });
});

const makeDevices = () => [
    { id: "device-id-abc", name: "Pixel 7", provider: "fcm" as const, createdAt: 1704067200000, lastActiveAt: 1704164645000 },
    { id: "device-id-xyz", name: "Galaxy S23", provider: "webpush" as const, createdAt: 1706745600000 }
];

const withDevices = () => ({ deviceStore: { devices: makeDevices() } });

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

describe("DevicesLayout", () => {
    test("renders a row per registered device", () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(screen.getByText("Galaxy S23")).toBeInTheDocument();
    });

    test("shows the empty state when no devices are registered", () => {
        getDevices.mockResolvedValue([]);
        renderWithProviders(<DevicesLayout />, { preloadedState: { deviceStore: { devices: [] } } });

        expect(screen.getByText(/no devices registered/i)).toBeInTheDocument();
    });

    test("exposes the Manage and Android-device help triggers as named native buttons", () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        for (const name of ["Manage", "About Android devices"]) {
            const button = screen.getByRole("button", { name });
            expect(button.tagName).toBe("BUTTON");
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(button.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("opens the Android Devices information popover with actionable troubleshooting guidance", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        const helpButton = screen.getByRole("button", { name: "About Android devices" });
        helpButton.focus();
        await userEvent.keyboard("{Enter}");

        const guidance = await screen.findByText(
            "This list shows devices registered with your Gator server to receive notifications " +
            "and other messages. If your device is missing, choose Refresh Devices from the Manage " +
            "menu. If it is still missing, open the Gator client and verify notification permission " +
            "and device registration.",
            { exact: true }
        );
        expect(guidance).toBeInTheDocument();
        expect(guidance).toHaveTextContent("choose Refresh Devices from the Manage menu");
        expect(guidance).toHaveTextContent("verify notification permission and device registration");
        expect(document.body).not.toHaveTextContent(/contact us/i);
        expect(helpButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(guidance).not.toBeInTheDocument());
        await waitFor(() => expect(helpButton).toHaveFocus());
        expect(helpButton).toHaveAttribute("aria-expanded", "false");
    });

    test("opens Manage from the keyboard and exposes native menu actions with decorative icons", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");

        for (const name of ["Refresh Devices", "Send Test Notification", "Clear notification registrations"]) {
            const item = await screen.findByRole("menuitem", { name });
            expect(item.tagName).toBe("BUTTON");
            expect(item).toHaveAttribute("type", "button");
            expect(item.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(item.querySelector("svg")).toHaveAttribute("focusable", "false");
        }

        const highlightedItem = screen.getByRole("menuitem", { name: "Refresh Devices" });
        expect(highlightedItem).toHaveFocus();
        expect(highlightedItem).toHaveAttribute("data-hovered", "true");
        expect(highlightedItem).toHaveClass("gator-menu-item");
    });

    test("non-dialog Manage actions close immediately and preserve focus through settlement and Escape", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        await waitFor(() => expect(getDevices).toHaveBeenCalledTimes(1));
        getDevices.mockClear();
        const refresh = deferred<ReturnType<typeof makeDevices>>();
        const send = deferred<{ total: number; sent: number; failed: number; configured: boolean }>();
        getDevices.mockReturnValueOnce(refresh.promise);
        sendTestNotification.mockReturnValueOnce(send.promise);

        const manageButton = screen.getByRole("button", { name: "Manage" });
        const aboutButton = screen.getByRole("button", { name: "About Android devices" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");
        const refreshItem = await screen.findByRole("menuitem", { name: "Refresh Devices" });
        refreshItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(manageButton).toHaveFocus();
        await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Refresh Devices" })).not.toBeInTheDocument());
        expect(getDevices).toHaveBeenCalledTimes(1);

        aboutButton.focus();
        await act(async () => {
            refresh.resolve(makeDevices());
            await refresh.promise;
        });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledWith({
            id: "devices",
            description: "Successfully refreshed devices!"
        }));
        expect(aboutButton).toHaveFocus();

        manageButton.focus();
        await userEvent.keyboard("{Enter}");
        const sendItem = await screen.findByRole("menuitem", { name: "Send Test Notification" });
        sendItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(manageButton).toHaveFocus();
        await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Send Test Notification" })).not.toBeInTheDocument());
        expect(screen.getByRole("status", { name: "Test notification status" })).toHaveTextContent("Sending test notification…");

        aboutButton.focus();
        await act(async () => {
            send.resolve({ total: 2, sent: 2, failed: 0, configured: true });
            await send.promise;
        });
        await waitFor(() => expect(screen.queryByRole("status", { name: "Test notification status" })).not.toBeInTheDocument());
        expect(showSuccessToast).toHaveBeenCalledWith({
            id: "test-push",
            description: "Test notification sent to 2 device(s)!"
        });
        expect(aboutButton).toHaveFocus();

        manageButton.focus();
        await userEvent.keyboard("{Enter}");
        await screen.findByRole("menuitem", { name: "Refresh Devices" });
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Refresh Devices" })).not.toBeInTheDocument());
        await waitFor(() => expect(manageButton).toHaveFocus());
    });

    test.each([
        new Error("/Users/private/Library/device-token.json bearer=DEVICE_TOKEN_CANARY"),
        "PRIVATE_DEVICE_REFRESH_STRING_CANARY"
    ])("a failed manual refresh keeps private rejection detail out of its toast", async rejection => {
        getDevices.mockRejectedValue(rejection);
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Devices" }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "devices",
            description: "Failed to refresh devices. Please try again."
        }));
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(String(rejection));
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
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

    test("keeps one test-notification send in flight and exposes honest pending feedback", async () => {
        const firstSend = deferred<{ total: number; sent: number; failed: number; configured: boolean }>();
        sendTestNotification
            .mockReturnValueOnce(firstSend.promise)
            .mockResolvedValueOnce({ total: 2, sent: 2, failed: 0, configured: true });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        const manageButton = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manageButton);
        const sendItem = await screen.findByRole("menuitem", { name: "Send Test Notification" });
        act(() => {
            sendItem.click();
            sendItem.click();
        });

        expect(sendTestNotification).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("status", { name: "Test notification status" })).toHaveTextContent("Sending test notification…");
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        await userEvent.click(manageButton);
        const pendingItem = await screen.findByRole("menuitem", { name: "Send Test Notification" });
        expect(pendingItem).toBeDisabled();
        expect(screen.getByRole("menuitem", { name: "Refresh Devices" })).toBeEnabled();
        expect(screen.getByRole("menuitem", { name: "Clear notification registrations" })).toBeEnabled();
        fireEvent.click(pendingItem);
        expect(sendTestNotification).toHaveBeenCalledTimes(1);

        firstSend.resolve({ total: 2, sent: 2, failed: 0, configured: true });

        await waitFor(() => expect(screen.queryByRole("status", { name: "Test notification status" })).not.toBeInTheDocument());
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(pendingItem).toBeEnabled());

        await userEvent.click(pendingItem);
        await waitFor(() => expect(sendTestNotification).toHaveBeenCalledTimes(2));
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

    test("Send Test Notification catches an IPC rejection without exposing its detail and permits a fresh attempt", async () => {
        sendTestNotification
            .mockRejectedValueOnce(new Error("sensitive provider detail"))
            .mockResolvedValueOnce({ total: 2, sent: 2, failed: 0, configured: true });
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        const manageButton = screen.getByRole("button", { name: "Manage" });
        await userEvent.click(manageButton);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Send Test Notification" }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "test-push",
            description: (
                "The test notification result could not be confirmed. Some devices may have received it; " +
                "check before sending another."
            )
        }));
        expect(showErrorToast).not.toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("sensitive provider detail") })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByRole("status", { name: "Test notification status" })).not.toBeInTheDocument();

        await userEvent.click(manageButton);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Send Test Notification" }));

        await waitFor(() => expect(sendTestNotification).toHaveBeenCalledTimes(2));
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "test-push",
            description: "Test notification sent to 2 device(s)!"
        });
    });

    test("suppresses late test-notification feedback after unmount", async () => {
        const send = deferred<{ total: number; sent: number; failed: number; configured: boolean }>();
        sendTestNotification.mockReturnValueOnce(send.promise);
        const { unmount } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Send Test Notification" }));
        expect(screen.getByRole("status", { name: "Test notification status" })).toHaveTextContent("Sending test notification…");

        unmount();
        await act(async () => {
            send.resolve({ total: 2, sent: 2, failed: 0, configured: true });
            await send.promise;
        });

        expect(sendTestNotification).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("keeps the same test-notification lease and pending result across a route remount", async () => {
        const firstSend = deferred<{ total: number; sent: number; failed: number; configured: boolean }>();
        sendTestNotification
            .mockReturnValueOnce(firstSend.promise)
            .mockResolvedValueOnce({ total: 2, sent: 2, failed: 0, configured: true });
        const firstMount = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Send Test Notification" }));
        expect(sendTestNotification).toHaveBeenCalledTimes(1);
        firstMount.unmount();

        renderWithProviders(
            <StrictMode>
                <DevicesLayout />
            </StrictMode>,
            { preloadedState: withDevices() }
        );
        expect(screen.getByRole("status", { name: "Test notification status" })).toHaveTextContent("Sending test notification…");
        const manageButton = screen.getByRole("button", { name: "Manage" });
        await userEvent.click(manageButton);
        const inheritedItem = await screen.findByRole("menuitem", { name: "Send Test Notification" });
        expect(inheritedItem).toBeDisabled();
        fireEvent.click(inheritedItem);
        expect(sendTestNotification).toHaveBeenCalledTimes(1);

        firstSend.resolve({ total: 2, sent: 2, failed: 0, configured: true });

        await waitFor(() => expect(screen.queryByRole("status", { name: "Test notification status" })).not.toBeInTheDocument());
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "test-push",
            description: "Test notification sent to 2 device(s)!"
        });
        await waitFor(() => expect(inheritedItem).toBeEnabled());

        await userEvent.click(inheritedItem);
        await waitFor(() => expect(sendTestNotification).toHaveBeenCalledTimes(2));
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

    test("explains registration removal and returns cancelled focus to the unchanged row", async () => {
        const { store } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        const actionName = "Remove notification registration for Pixel 7 (device-id-abc)";
        const removeAction = screen.getByRole("button", { name: actionName });

        removeAction.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)?"
        });
        expect(dialog).toHaveTextContent("This does not revoke a paired device credential.");
        expect(dialog).toHaveTextContent(
            "revoke the corresponding credential in the Paired Client Credentials section above"
        );
        expect(dialog).toHaveTextContent("rotate the shared server password for a legacy client");
        expect(screen.getByRole("button", { name: "Remove registration" })).toBeEnabled();

        await userEvent.click(screen.getByRole("button", { name: "No" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(screen.getByRole("button", { name: actionName })).toHaveFocus());
        expect(removeDevice).not.toHaveBeenCalled();
        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual([
            "device-id-abc",
            "device-id-xyz"
        ]);
    });

    test("keeps client-controlled labels from adding dialog markup", async () => {
        const hostileName = "Phone<br /><img src=x onerror=DEVICE_NAME_CANARY>";
        const hostileId = "id<&><br /><script>DEVICE_ID_CANARY</script>";
        const hostileDevice = {
            id: hostileId,
            name: hostileName,
            provider: "fcm" as const,
            createdAt: 1704067200000
        };
        getDevices.mockResolvedValue([hostileDevice]);
        renderWithProviders(<DevicesLayout />, {
            preloadedState: { deviceStore: { devices: [hostileDevice] } }
        });

        await userEvent.click(screen.getByRole("button", {
            name: `Remove notification registration for ${hostileName} (${hostileId})`
        }));

        const dialog = await screen.findByRole("dialog", {
            name: `Remove notification registration for ${hostileName} (${hostileId})?`
        });
        expect(dialog).toHaveTextContent(hostileName);
        expect(dialog).toHaveTextContent(hostileId);
        expect(dialog.querySelector("img")).toBeNull();
        expect(dialog.querySelector("script")).toBeNull();
    });

    test("keeps the row pending, removes only the confirmed id, and suppresses a stale list response", async () => {
        const staleList = deferred<ReturnType<typeof makeDevices>>();
        const removal = deferred<{ removed: string }>();
        getDevices.mockReturnValueOnce(staleList.promise);
        removeDevice.mockReturnValueOnce(removal.promise);
        const { store } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        await waitFor(() => expect(getDevices).toHaveBeenCalledTimes(1));
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(screen.getByRole("button", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)"
        }));
        const dialog = await screen.findByRole("dialog", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)?"
        });
        const accept = screen.getByRole("button", { name: "Remove registration" });
        act(() => {
            accept.click();
            accept.click();
        });

        expect(removeDevice).toHaveBeenCalledExactlyOnceWith("device-id-abc");
        expect(dialog).toBeInTheDocument();
        expect(accept).toBeDisabled();
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(store.getState().deviceStore.devices).toHaveLength(2);
        for (const action of screen.getAllByRole("button", { name: /Remove notification registration for/ })) {
            expect(action).toBeDisabled();
        }

        await act(async () => {
            removal.resolve({ removed: "device-id-abc" });
            await removal.promise;
        });

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual(["device-id-xyz"]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(screen.getByText("Galaxy S23")).toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "devices",
            description: "Removed the notification registration for Pixel 7."
        });

        await act(async () => {
            staleList.resolve(makeDevices());
            await staleList.promise;
        });

        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual(["device-id-xyz"]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
    });

    test("keeps a hostile removal failure in the dialog and retries the same idempotent action", async () => {
        const rawFailure = "/Users/private/Library/registration.json bearer=DEVICE_TOKEN_CANARY";
        removeDevice
            .mockRejectedValueOnce(new Error(rawFailure))
            .mockResolvedValueOnce({ removed: "different-device-id" })
            .mockResolvedValueOnce({ removed: "device-id-abc" });
        const { store } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(screen.getByRole("button", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)"
        }));
        const dialog = await screen.findByRole("dialog", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)?"
        });
        const accept = screen.getByRole("button", { name: "Remove registration" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Failed to remove the notification registration. Please try again.");
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(dialog).toBeInTheDocument();
        expect(accept).toBeEnabled();
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(store.getState().deviceStore.devices).toHaveLength(2);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(accept);

        await waitFor(() => expect(removeDevice).toHaveBeenCalledTimes(2));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Failed to remove the notification registration. Please try again."
        );
        expect(store.getState().deviceStore.devices).toHaveLength(2);
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Remove registration" }));

        await waitFor(() => expect(removeDevice).toHaveBeenCalledTimes(3));
        expect(removeDevice.mock.calls).toEqual([
            ["device-id-abc"],
            ["device-id-abc"],
            ["device-id-abc"]
        ]);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual(["device-id-xyz"]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "devices",
            description: "Removed the notification registration for Pixel 7."
        });
    });

    test("keeps one removal lease across a route remount and rejects the remount's stale GET", async () => {
        const removal = deferred<{ removed: string }>();
        const staleList = deferred<ReturnType<typeof makeDevices>>();
        removeDevice.mockReturnValueOnce(removal.promise);
        const store = makeStore(withDevices());
        const firstMount = renderWithProviders(<DevicesLayout />, { store });
        await waitFor(() => expect(getDevices).toHaveBeenCalledTimes(1));

        await userEvent.click(screen.getByRole("button", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)"
        }));
        await userEvent.click(await screen.findByRole("button", { name: "Remove registration" }));
        expect(removeDevice).toHaveBeenCalledExactlyOnceWith("device-id-abc");

        firstMount.unmount();
        getDevices.mockClear();
        getDevices.mockReturnValueOnce(staleList.promise);
        renderWithProviders(<DevicesLayout />, { store });
        await waitFor(() => expect(getDevices).toHaveBeenCalledTimes(1));

        const inheritedAction = screen.getByRole("button", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)"
        });
        expect(inheritedAction).toBeDisabled();
        fireEvent.click(inheritedAction);
        expect(removeDevice).toHaveBeenCalledTimes(1);

        await act(async () => {
            removal.resolve({ removed: "device-id-abc" });
            await removal.promise;
        });

        await waitFor(() => expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument());
        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual(["device-id-xyz"]);

        await act(async () => {
            staleList.resolve(makeDevices());
            await staleList.promise;
        });

        expect(removeDevice).toHaveBeenCalledTimes(1);
        expect(store.getState().deviceStore.devices.map(device => device.id)).toEqual(["device-id-xyz"]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
    });

    test("keeps the confirmation pending and devices visible until the purge is confirmed", async () => {
        const purge = deferred<{ removed: number }>();
        clearDevices.mockReturnValueOnce(purge.promise);
        const { store } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Clear notification registrations"));

        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(dialog).toHaveTextContent("This does not revoke access.");
        expect(dialog).not.toHaveTextContent(/re-register your Gator client/i);
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        act(() => {
            accept.click();
            accept.click();
        });

        expect(clearDevices).toHaveBeenCalledTimes(1);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(store.getState().deviceStore.devices).toHaveLength(2);
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(clearDevices).toHaveBeenCalledTimes(1);
        expect(store.getState().deviceStore.devices).toHaveLength(2);

        purge.resolve({ removed: 2 });

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().deviceStore.devices).toEqual([]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(screen.getByText(/no devices registered/i)).toBeInTheDocument();
        expect(clearDevices).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "devices",
            description: "Cleared 2 notification registration(s)."
        });
    });

    test("returns focus to Manage after cancelling Clear notification registrations from its removed menu item", async () => {
        renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });

        const manage = screen.getByRole("button", { name: "Manage" });
        manage.focus();
        await userEvent.keyboard("{Enter}");
        const clearItem = await screen.findByRole("menuitem", { name: "Clear notification registrations" });
        clearItem.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const decline = screen.getByRole("button", { name: "No" });
        const accept = screen.getByRole("button", { name: "Yes" });
        await waitFor(() => expect(decline).toHaveFocus());
        await userEvent.tab();
        expect(accept).toHaveFocus();
        await userEvent.tab();
        expect(decline).toHaveFocus();
        await userEvent.click(decline);

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(clearDevices).not.toHaveBeenCalled();
    });

    test("keeps a hostile purge failure in the dialog and allows a successful retry", async () => {
        const rawFailure = "/Users/private/Library/device-token.json bearer=DEVICE_TOKEN_CANARY";
        clearDevices
            .mockRejectedValueOnce(new Error(rawFailure))
            .mockResolvedValueOnce({ removed: 2 });
        const { store } = renderWithProviders(<DevicesLayout />, { preloadedState: withDevices() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Clear notification registrations"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Failed to clear notification registrations. Please try again.");
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(store.getState().deviceStore.devices).toHaveLength(2);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(accept);

        await waitFor(() => expect(clearDevices).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().deviceStore.devices).toEqual([]);
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "devices",
            description: "Cleared 2 notification registration(s)."
        });
    });
});
