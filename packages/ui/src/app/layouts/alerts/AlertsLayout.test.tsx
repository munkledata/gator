import { afterEach, describe, expect, test, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";
import { add } from "../../slices/NotificationsSlice";

const { clearAlertsRequest, markAlertsAsReadRequest, mockInvoke, mockRequest } = vi.hoisted(() => ({
    clearAlertsRequest: vi.fn().mockResolvedValue(undefined),
    markAlertsAsReadRequest: vi.fn().mockResolvedValue(undefined),
    mockInvoke: vi.fn().mockResolvedValue(undefined),
    mockRequest: vi.fn().mockResolvedValue({ updated: 1 })
}));

vi.mock("lib/apiClient", () => ({
    invoke: mockInvoke,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: mockRequest }
}));
vi.mock("../../actions/NotificationActions", () => ({
    clearAlerts: clearAlertsRequest,
    markAlertsAsRead: markAlertsAsReadRequest
}));

import { AlertsLayout } from "./AlertsLayout";

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

const withAlert = {
    preloadedState: {
        notificationStore: {
            max: 25,
            notifications: [
                {
                    id: 1,
                    message: "Connection recovered",
                    type: "info",
                    timestamp: new Date("2024-01-01T00:00:00Z"),
                    read: false
                }
            ]
        }
    }
};

describe("AlertsLayout", () => {
    test("exposes a real page heading and native button menu controls", async () => {
        renderWithProviders(<AlertsLayout />, withAlert);

        expect(screen.getByRole("heading", { level: 1, name: "Notifications / Alerts (1)" })).toBeInTheDocument();
        const manage = screen.getByRole("button", { name: "Manage" });
        expect(manage).toHaveAttribute("type", "button");

        await userEvent.click(manage);
        expect(await screen.findByRole("menuitem", { name: "Clear Alerts" })).toHaveAttribute("type", "button");
        expect(await screen.findByRole("menuitem", { name: "Mark All as Read" })).toHaveAttribute("type", "button");
    });

    test("keeps the alert state understandable without color or icons", () => {
        renderWithProviders(<AlertsLayout />, withAlert);

        const row = screen.getByText("Connection recovered").closest("tr") as HTMLElement;
        expect(row).toHaveTextContent("Information");
        expect(row).toHaveTextContent("Unread");
    });

    test("does not mark alerts read during StrictMode replay or unmount", () => {
        const { unmount } = renderWithProviders(
            <StrictMode>
                <AlertsLayout />
            </StrictMode>,
            withAlert
        );

        expect(markAlertsAsReadRequest).not.toHaveBeenCalled();
        unmount();
        expect(markAlertsAsReadRequest).not.toHaveBeenCalled();
    });

    test("truthfully explains the empty alert history and disables no-op mutations", async () => {
        renderWithProviders(<AlertsLayout />);

        expect(screen.getByRole("status")).toHaveTextContent(
            "No alerts. The server adds one when the Messages helper stays disconnected"
        );
        expect(screen.getByText(/restarting Gator clears them\. Use Logs for other diagnostic details/)).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        expect(await screen.findByRole("menuitem", { name: "Clear Alerts" })).toBeDisabled();
        expect(await screen.findByRole("menuitem", { name: "Mark All as Read" })).toBeDisabled();
    });

    test("cancels clear confirmation without a request and restores focus to Manage", async () => {
        renderWithProviders(<AlertsLayout />, withAlert);
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Clear Alerts" }));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(dialog).toHaveTextContent("Clear every alert from this server? This cannot be undone.");
        expect(clearAlertsRequest).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "No" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(screen.getByText("Connection recovered")).toBeInTheDocument();
        expect(clearAlertsRequest).not.toHaveBeenCalled();
    });

    test("returns focus to Manage when its menu is dismissed with Escape", async () => {
        renderWithProviders(<AlertsLayout />, withAlert);
        const manage = screen.getByRole("button", { name: "Manage" });

        manage.focus();
        await userEvent.keyboard("{Enter}");
        const markRead = await screen.findByRole("menuitem", { name: "Mark All as Read" });
        markRead.focus();
        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("keeps alerts until confirmed and blocks pending duplicates and dismissal", async () => {
        const request = deferred<void>();
        clearAlertsRequest.mockReturnValueOnce(request.promise);
        const { store } = renderWithProviders(<AlertsLayout />, withAlert);
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Clear Alerts" }));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Clear Alerts" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        await userEvent.click(accept);

        expect(clearAlertsRequest).toHaveBeenCalledExactlyOnceWith();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(screen.getByText("Connection recovered")).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Notifications / Alerts (1)" })).toBeInTheDocument();
        expect(store.getState().notificationStore.notifications).toHaveLength(1);

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(clearAlertsRequest).toHaveBeenCalledTimes(1);
        expect(store.getState().notificationStore.notifications).toHaveLength(1);

        request.resolve();

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().notificationStore.notifications).toEqual([]);
        expect(screen.queryByText("Connection recovered")).not.toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent("No alerts.");
        expect(clearAlertsRequest).toHaveBeenCalledTimes(1);
    });

    test("keeps alerts on a hostile failure and allows a successful retry", async () => {
        const rawFailure = "CLEAR_ALERTS_CANARY /Users/alice/config.db token=private";
        clearAlertsRequest.mockRejectedValueOnce(new Error(rawFailure)).mockResolvedValueOnce(undefined);
        const { store } = renderWithProviders(<AlertsLayout />, withAlert);
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Clear Alerts" }));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Clear Alerts" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The alert clear result could not be confirmed. Review the list before trying again."
        );
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(dialog).toBeInTheDocument();
        expect(accept).toBeEnabled();
        expect(screen.getByText("Connection recovered")).toBeInTheDocument();
        expect(store.getState().notificationStore.notifications).toHaveLength(1);

        await userEvent.click(accept);

        await waitFor(() => expect(clearAlertsRequest).toHaveBeenCalledTimes(2));
        expect(clearAlertsRequest).toHaveBeenNthCalledWith(2);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().notificationStore.notifications).toEqual([]);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
    });

    test("waits for confirmation, blocks same-turn duplicates, and leaves newer alerts unread", async () => {
        const request = deferred<void>();
        markAlertsAsReadRequest.mockReturnValueOnce(request.promise);
        const { store } = renderWithProviders(<AlertsLayout />, withAlert);
        const manage = screen.getByRole("button", { name: "Manage" });
        const alertsRegion = screen.getByRole("region", { name: "Alerts" });

        await userEvent.click(manage);
        const markRead = await screen.findByRole("menuitem", { name: "Mark All as Read" });
        act(() => {
            markRead.click();
            markRead.click();
        });

        expect(markAlertsAsReadRequest).toHaveBeenCalledExactlyOnceWith([1]);
        expect(alertsRegion).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Marking alerts as read");
        expect(screen.getByText("Connection recovered").closest("tr")).toHaveTextContent("Unread");
        await waitFor(() => expect(manage).toHaveFocus());

        await userEvent.click(manage);
        expect(await screen.findByRole("menuitem", { name: "Clear Alerts" })).toBeDisabled();
        expect(await screen.findByRole("menuitem", { name: "Mark All as Read" })).toBeDisabled();

        act(() => {
            store.dispatch(
                add({
                    id: 2,
                    message: "New warning",
                    type: "warn",
                    timestamp: new Date("2024-01-02T00:00:00Z"),
                    read: false
                })
            );
        });
        expect(screen.getByRole("heading", { name: "Notifications / Alerts (2)" })).toBeInTheDocument();

        await act(async () => {
            request.resolve();
            await request.promise;
        });

        await waitFor(() => expect(alertsRegion).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText("Connection recovered").closest("tr")).toHaveTextContent("Read");
        expect(screen.getByText("New warning").closest("tr")).toHaveTextContent("Unread");
        expect(screen.getByRole("heading", { name: "Notifications / Alerts (1)" })).toBeInTheDocument();
        expect(markAlertsAsReadRequest).toHaveBeenCalledTimes(1);
    });

    test("keeps alerts unread on a hostile mark-read failure and allows retry", async () => {
        const rawFailure = "MARK_READ_CANARY /Users/alice/config.db token=private";
        markAlertsAsReadRequest.mockRejectedValueOnce(rawFailure).mockResolvedValueOnce(undefined);
        const { store } = renderWithProviders(<AlertsLayout />, withAlert);
        const alertsRegion = screen.getByRole("region", { name: "Alerts" });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Mark All as Read" }));

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The mark-read result could not be confirmed. Review the list before trying again."
        );
        expect(alert).toHaveFocus();
        expect(alertsRegion).toHaveAttribute("aria-busy", "false");
        expect(alertsRegion).toHaveAttribute("aria-describedby", alert.id);
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(store.getState().notificationStore.notifications[0]?.read).toBe(false);

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Mark All as Read" }));

        await waitFor(() => expect(markAlertsAsReadRequest).toHaveBeenCalledTimes(2));
        expect(markAlertsAsReadRequest).toHaveBeenNthCalledWith(2, [1]);
        await waitFor(() => expect(screen.getByText("Connection recovered").closest("tr")).toHaveTextContent("Read"));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
    });

    test("applies an explicitly requested mark-read confirmation after leaving the page", async () => {
        const request = deferred<void>();
        markAlertsAsReadRequest.mockReturnValueOnce(request.promise);
        const { store, unmount } = renderWithProviders(<AlertsLayout />, withAlert);

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Mark All as Read" }));
        expect(markAlertsAsReadRequest).toHaveBeenCalledExactlyOnceWith([1]);

        unmount();
        await act(async () => {
            request.resolve();
            await request.promise;
        });

        await waitFor(() => expect(store.getState().notificationStore.notifications[0]?.read).toBe(true));
        expect(markAlertsAsReadRequest).toHaveBeenCalledTimes(1);
    });
});
