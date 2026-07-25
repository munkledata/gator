import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// invoke() is the data seam for get-scheduled-messages; stub lib/apiClient so nothing hits a socket.
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("lib/apiClient", () => ({
    invoke: invokeMock,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

// The create/delete seams live in IpcUtils. Provide the ones this layout (and the store
// slices testUtils loads) reach for.
vi.mock("app/utils/IpcUtils", () => ({
    createScheduledMessage: vi.fn(),
    deleteScheduledMessage: vi.fn(),
    deleteScheduledMessages: vi.fn(),
    getDevices: vi.fn().mockResolvedValue([]),
    clearDevices: vi.fn().mockResolvedValue(undefined)
}));

import { ScheduledMessagesLayout } from "./ScheduledMessagesLayout";
import { deleteScheduledMessage, deleteScheduledMessages } from "app/utils/IpcUtils";
import { showSuccessToast, showErrorToast } from "app/utils/ToastUtils";

afterEach(cleanup);

// get-scheduled-messages returns class-ish objects whose dates are Date instances
// (normalizeMessage calls .getTime() on them).
const makeMessages = () => [
    {
        id: 3,
        type: "send-message",
        payload: { chatGuid: "iMessage;-;+15550001111", message: "Pending hello", method: "private-api" },
        scheduledFor: new Date("2024-06-01T12:00:00Z"),
        sentAt: null,
        schedule: { type: "once" },
        status: "pending",
        created: 100
    },
    {
        id: 7,
        type: "send-message",
        payload: { chatGuid: "iMessage;-;+15552223333", message: "Weekly note", method: "private-api" },
        scheduledFor: new Date("2024-06-02T12:00:00Z"),
        sentAt: null,
        schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
        status: "pending",
        created: 200
    }
];

const setInvoke = (messages: any[]) => {
    invokeMock.mockImplementation((channel: string) => {
        if (channel === "get-scheduled-messages") return Promise.resolve(messages);
        // The always-mounted ScheduledMessageDialog fetches chats on mount.
        if (channel === "get-chats") return Promise.resolve([]);
        return Promise.resolve(undefined);
    });
};

beforeEach(() => {
    vi.clearAllMocks();
    setInvoke(makeMessages());
});

describe("ScheduledMessagesLayout", () => {
    test("loads and renders a row per scheduled message", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);

        expect(await screen.findByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
    });

    test("shows the empty state when nothing is scheduled", async () => {
        setInvoke([]);
        renderWithProviders(<ScheduledMessagesLayout />);

        expect(await screen.findByText(/have not scheduled any messages/i)).toBeInTheDocument();
    });

    test("Refresh List re-fetches and toasts", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        invokeMock.mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Refresh List"));

        expect(invokeMock).toHaveBeenCalledWith("get-scheduled-messages");
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("Delete All confirms then calls the bulk-delete seam", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Delete All"));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(deleteScheduledMessages).toHaveBeenCalled();
    });

    test("clicking a row's delete cell deletes that message by id", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        const row = (await screen.findByText("Pending hello")).closest("tr") as HTMLElement;

        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[cells.length - 1]);

        expect(deleteScheduledMessage).toHaveBeenCalledWith(3);
    });

    test("a failed single-row delete toasts an error and keeps the row", async () => {
        (deleteScheduledMessage as any).mockRejectedValueOnce(new Error("nope"));
        renderWithProviders(<ScheduledMessagesLayout />);
        const row = (await screen.findByText("Pending hello")).closest("tr") as HTMLElement;

        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[cells.length - 1]);

        expect(deleteScheduledMessage).toHaveBeenCalledWith(3);
        await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalled());
        // The delete failed, so the row must still be present.
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
    });

    test("a failed Delete All toasts an error and leaves the messages intact", async () => {
        (deleteScheduledMessages as any).mockRejectedValueOnce(new Error("nope"));
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Delete All"));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(deleteScheduledMessages).toHaveBeenCalled();
        await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalled());
        // The bulk delete failed, so the messages must still be rendered.
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
    });

    test("a failed load clears the loader and shows the empty state", async () => {
        invokeMock.mockImplementation((channel: string) => {
            if (channel === "get-scheduled-messages") return Promise.reject(new Error("boom"));
            if (channel === "get-chats") return Promise.resolve([]);
            return Promise.resolve(undefined);
        });
        renderWithProviders(<ScheduledMessagesLayout />);

        // The catch closes the loader and falls through to the empty state
        // rather than leaving a hung Loader.
        expect(await screen.findByText(/have not scheduled any messages/i)).toBeInTheDocument();
        expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    });
});
