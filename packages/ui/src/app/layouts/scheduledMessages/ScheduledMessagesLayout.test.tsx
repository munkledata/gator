import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ScheduledMessageV1 } from "@bluebubbles/protocol";
import { act, cleanup, fireEvent, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";
import { ApiError } from "lib/apiClient";

const { offEventMock, onEventMock, requestMock } = vi.hoisted(() => ({
    offEventMock: vi.fn(),
    onEventMock: vi.fn(),
    requestMock: vi.fn()
}));
vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return {
        ...actual,
        onEvent: onEventMock,
        offEvent: offEventMock,
        apiClient: { request: requestMock }
    };
});

vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ScheduledMessagesLayout } from "./ScheduledMessagesLayout";
import { showErrorToast, showSuccessToast } from "app/utils/ToastUtils";

const UUID_ONE = "2bf87e43-3cf5-472d-9ba7-c4f3a3c82a01";
const UUID_TWO = "880475cf-208d-41ec-b6dc-06eaf753940a";
const UUID_CREATED = "557ece4a-29bb-41eb-8574-0fb4ca11f301";

const makeMessages = (): ScheduledMessageV1[] => [
    {
        id: UUID_ONE,
        chatGuid: "iMessage;-;+15550001111",
        text: "Pending hello",
        scheduledFor: Date.parse("2099-06-01T12:00:00Z"),
        status: "pending",
        method: "apple-script",
        attachmentName: "existing.png"
        // schedule intentionally omitted by the daemon for a one-time send.
    },
    {
        id: UUID_TWO,
        chatGuid: "iMessage;-;+15552223333",
        text: "Weekly note",
        scheduledFor: Date.parse("2099-06-02T12:00:00Z"),
        schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
        status: "pending"
    }
];

let serverMessages: ScheduledMessageV1[];
let listFailure: Error | null;
let listGate: Promise<void> | null;
let createFailure: Error | null;
let createGate: Promise<void> | null;
let createAppliesBeforeFailure: boolean;
let deleteAllFailure: Error | null;
let deleteAllGate: Promise<void> | null;
let updateFailure: Error | null;
let contractViolationIds: Set<string>;

function installFakeDaemon(): void {
    requestMock.mockImplementation(async (method: string, path: string, data?: unknown) => {
        if (method === "GET" && path === "/api/v1/scheduled-message") {
            if (listFailure) throw listFailure;
            const scheduledMessages = serverMessages.map(message => ({ ...message }));
            if (listGate) await listGate;
            return { scheduledMessages };
        }
        if (method === "POST" && path === "/api/v1/chat/query") {
            return { chats: [] };
        }
        if (method === "POST" && path === "/api/v1/scheduled-message") {
            const input = data as Omit<ScheduledMessageV1, "id" | "status">;
            const created: ScheduledMessageV1 = { ...input, id: UUID_CREATED, status: "pending" };
            if (createFailure) {
                if (createAppliesBeforeFailure) serverMessages.push(created);
                throw createFailure;
            }
            if (createGate) await createGate;
            serverMessages.push(created);
            return created;
        }
        if (method === "PUT" && path.startsWith("/api/v1/scheduled-message/")) {
            if (updateFailure) throw updateFailure;
            const id = decodeURIComponent(path.slice("/api/v1/scheduled-message/".length));
            const index = serverMessages.findIndex(message => message.id === id);
            if (index < 0) throw new Error("no such scheduled message");
            const patch = data as Partial<ScheduledMessageV1> & { attachmentData?: string | null };
            const publicPatch = { ...patch };
            delete publicPatch.attachmentData;
            const updated: ScheduledMessageV1 = { ...serverMessages[index], ...publicPatch, id };
            if (patch.attachmentName === null) delete updated.attachmentName;
            serverMessages[index] = updated;
            return updated;
        }
        if (method === "DELETE" && path === "/api/v1/scheduled-message") {
            if (deleteAllFailure) throw deleteAllFailure;
            if (deleteAllGate) await deleteAllGate;
            const removed = serverMessages.length;
            serverMessages = [];
            return { removed };
        }
        if (method === "DELETE" && path.startsWith("/api/v1/scheduled-message/")) {
            const id = decodeURIComponent(path.slice("/api/v1/scheduled-message/".length));
            // Answer as the real daemon does: { removed: true }, a 404 for an unknown id, or a 500 when
            // its answer fails its own output check.
            if (contractViolationIds.has(id)) {
                throw new ApiError("operation returned an invalid response", 500, "contract_violation");
            }
            const before = serverMessages.length;
            serverMessages = serverMessages.filter(message => message.id !== id);
            if (serverMessages.length === before) {
                throw new ApiError("no such scheduled message", 404, "scheduled_message_not_found");
            }
            return { removed: true };
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    serverMessages = makeMessages();
    listFailure = null;
    listGate = null;
    createFailure = null;
    createGate = null;
    createAppliesBeforeFailure = false;
    deleteAllFailure = null;
    deleteAllGate = null;
    updateFailure = null;
    contractViolationIds = new Set();
    installFakeDaemon();
});

afterEach(cleanup);

describe("ScheduledMessagesLayout", () => {
    test("loads actual flat JSON DTOs and subscribes to updates", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);

        expect(await screen.findByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/scheduled-message");
        expect(onEventMock).toHaveBeenCalledWith("scheduled-message-update", expect.any(Function));
    });

    test("exposes the Manage and information triggers as named native buttons", () => {
        renderWithProviders(<ScheduledMessagesLayout />);

        for (const name of ["Manage", "About scheduled messages"]) {
            const button = screen.getByRole("button", { name });
            expect(button.tagName).toBe("BUTTON");
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(button.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("opens and closes the scheduled-message information popover from the keyboard", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);

        const infoButton = screen.getByRole("button", { name: "About scheduled messages" });
        infoButton.focus();
        await userEvent.keyboard("{Enter}");

        const information = await screen.findByText(/messages scheduled to be sent later/i);
        expect(information).toBeInTheDocument();
        expect(infoButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(information).not.toBeInTheDocument());
        await waitFor(() => expect(infoButton).toHaveFocus());
        expect(infoButton).toHaveAttribute("aria-expanded", "false");
    });

    test("opens Manage from the keyboard and exposes native menu actions with decorative icons", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");

        expect(await screen.findByRole("menuitem", { name: "Create New" })).toHaveFocus();
        for (const name of ["Create New", "Refresh List", "Delete All"]) {
            const item = await screen.findByRole("menuitem", { name });
            expect(item.tagName).toBe("BUTTON");
            expect(item).toHaveAttribute("type", "button");
            expect(item.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(item.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("returns focus to Manage after cancelling Create New from its removed menu item", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        const manage = screen.getByRole("button", { name: "Manage" });
        manage.focus();
        await userEvent.keyboard("{Enter}");
        const create = await screen.findByRole("menuitem", { name: "Create New" });
        create.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Schedule a Message" });
        expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("returns focus to the exact persistent scheduled-message edit button after cancelling", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        const edit = screen.getByRole("button", { name: "Edit scheduled message Pending hello" });
        edit.focus();
        await userEvent.keyboard("{Enter}");
        const dialog = await screen.findByRole("dialog", { name: "Edit Scheduled Message" });
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(edit).toHaveFocus());
    });

    test("deleting one scheduled message asks for confirmation first", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const deletePattern = /^Delete scheduled message .*Pending hello/;
        await userEvent.click(screen.getByRole("button", { name: deletePattern }));
        const dialog = await screen.findByRole("dialog", { name: "Delete scheduled message?" });
        expect(requestMock.mock.calls.some(([method]) => method === "DELETE")).toBe(false);
        await userEvent.click(screen.getByRole("button", { name: "No" }));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(screen.getByText("Pending hello")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: deletePattern }));
        await screen.findByRole("dialog", { name: "Delete scheduled message?" });
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));
        await waitFor(() => expect(screen.queryByText("Pending hello")).not.toBeInTheDocument());
        expect(
            requestMock.mock.calls.some(
                ([method, requestPath]) =>
                    method === "DELETE" && requestPath === `/api/v1/scheduled-message/${UUID_ONE}`
            )
        ).toBe(true);
    });

    test("returns focus to Manage after cancelling Delete All from its removed menu item", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        const manage = screen.getByRole("button", { name: "Manage" });
        manage.focus();
        await userEvent.keyboard("{Enter}");
        const deleteAll = await screen.findByRole("menuitem", { name: "Delete All" });
        deleteAll.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "No" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("Refresh List works from the keyboard and only toasts after the GET succeeds", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        vi.mocked(showSuccessToast).mockClear();

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");
        const refreshItem = await screen.findByRole("menuitem", { name: "Refresh List" });
        refreshItem.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledOnce());
        expect(requestMock).toHaveBeenLastCalledWith("GET", "/api/v1/scheduled-message");
    });

    test("keeps create pending until the exact response and blocks duplicate dismissal", async () => {
        let resolveCreate!: () => void;
        createGate = new Promise<void>(resolve => {
            resolveCreate = resolve;
        });
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Create New" }));
        const dialog = await screen.findByRole("dialog", { name: "Schedule a Message" });
        const form = screen.getByRole("form", { name: "Scheduled message" });
        const guidInput = screen.getByLabelText("Phone Number / Chat GUID");
        const messageInput = screen.getByLabelText("Message");
        const dateInput = screen.getByLabelText("Scheduled For");
        const create = screen.getByRole("button", { name: "Create" });
        const cancel = screen.getByRole("button", { name: "Cancel" });
        await userEvent.type(guidInput, "+15551230000");
        await userEvent.type(messageInput, "Created later");
        fireEvent.change(dateInput, {
            target: { value: "2099-07-01T10:30" }
        });

        act(() => {
            create.click();
            create.click();
        });

        await waitFor(() =>
            expect(
                requestMock.mock.calls.filter(call => call[0] === "POST" && call[1] === "/api/v1/scheduled-message")
            ).toHaveLength(1)
        );
        expect(dialog).toBeInTheDocument();
        expect(form).toHaveAttribute("aria-busy", "true");
        expect(create).toBeDisabled();
        expect(cancel).toBeDisabled();
        expect(guidInput).toHaveValue("+15551230000");
        expect(messageInput).toHaveValue("Created later");
        expect(dateInput).toHaveValue("2099-07-01T10:30");
        expect(screen.queryByText("Created later")).not.toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(cancel);
        fireEvent.click(create);
        expect(dialog).toBeInTheDocument();
        expect(guidInput).toHaveValue("+15551230000");
        expect(messageInput).toHaveValue("Created later");
        expect(dateInput).toHaveValue("2099-07-01T10:30");
        expect(
            requestMock.mock.calls.filter(call => call[0] === "POST" && call[1] === "/api/v1/scheduled-message")
        ).toHaveLength(1);

        await act(async () => resolveCreate());

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(await screen.findByText("Created later")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (3)")).toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledWith(
            "POST",
            "/api/v1/scheduled-message",
            expect.objectContaining({
                chatGuid: "iMessage;-;+15551230000",
                text: "Created later",
                scheduledFor: new Date("2099-07-01T10:30").getTime()
            })
        );
        const postBody = requestMock.mock.calls.find(
            call => call[0] === "POST" && call[1] === "/api/v1/scheduled-message"
        )?.[2] as Record<string, unknown>;
        expect(postBody).not.toHaveProperty("payload");
        expect(postBody).not.toHaveProperty("id");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            description: "Successfully created Scheduled message!"
        });
        expect(showErrorToast).not.toHaveBeenCalled();
    }, 15000);

    test("reconciles an applied create rejection and blocks a duplicate attempt", async () => {
        const privateCanary = "token=CREATE_CANARY /Users/alice/private/scheduled-message.json";
        createFailure = new Error(privateCanary);
        createAppliesBeforeFailure = true;
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Create New" }));
        const dialog = await screen.findByRole("dialog", { name: "Schedule a Message" });
        const form = screen.getByRole("form", { name: "Scheduled message" });
        const guidInput = screen.getByLabelText("Phone Number / Chat GUID");
        const messageInput = screen.getByLabelText("Message");
        const dateInput = screen.getByLabelText("Scheduled For");
        const create = screen.getByRole("button", { name: "Create" });
        const cancel = screen.getByRole("button", { name: "Cancel" });
        await userEvent.type(guidInput, "+15551230000");
        await userEvent.type(messageInput, "Applied once");
        fireEvent.change(dateInput, {
            target: { value: "2099-07-01T10:30" }
        });
        await userEvent.click(create);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The create result could not be confirmed. Review Scheduled Messages before creating it again."
        );
        expect(alert).not.toHaveTextContent(/try again/i);
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(dialog).toBeInTheDocument();
        expect(form).toHaveAttribute("aria-busy", "false");
        expect(create).toBeDisabled();
        expect(cancel).toBeEnabled();
        expect(guidInput).toHaveValue("+15551230000");
        expect(messageInput).toHaveValue("Applied once");
        expect(dateInput).toHaveValue("2099-07-01T10:30");
        expect(screen.getAllByText("Applied once")).toHaveLength(1);
        expect(screen.getByText("Scheduled Messages (3)")).toBeInTheDocument();
        expect(serverMessages.filter(message => message.id === UUID_CREATED)).toHaveLength(1);
        expect(
            requestMock.mock.calls.filter(call => call[0] === "GET" && call[1] === "/api/v1/scheduled-message")
        ).toHaveLength(2);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        fireEvent.submit(form);
        fireEvent.click(create);
        expect(
            requestMock.mock.calls.filter(call => call[0] === "POST" && call[1] === "/api/v1/scheduled-message")
        ).toHaveLength(1);
        expect(serverMessages.filter(message => message.id === UUID_CREATED)).toHaveLength(1);

        await userEvent.click(cancel);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(screen.getByText("Scheduled Messages (3)")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    }, 15000);

    test("retains the last confirmed list when create and reconciliation both fail", async () => {
        const createCanary = "token=CREATE_CANARY /Users/alice/private/scheduled-message.json";
        const listCanary = "token=LIST_CANARY /Users/alice/private/schedule.db";
        createFailure = new Error(createCanary);
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        listFailure = new Error(listCanary);
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Create New" }));
        const dialog = await screen.findByRole("dialog", { name: "Schedule a Message" });
        const form = screen.getByRole("form", { name: "Scheduled message" });
        const guidInput = screen.getByLabelText("Phone Number / Chat GUID");
        const messageInput = screen.getByLabelText("Message");
        const create = screen.getByRole("button", { name: "Create" });
        const cancel = screen.getByRole("button", { name: "Cancel" });
        await userEvent.type(guidInput, "+15551230000");
        await userEvent.type(messageInput, "Unconfirmed create");
        fireEvent.change(screen.getByLabelText("Scheduled For"), {
            target: { value: "2099-07-01T10:30" }
        });
        await userEvent.click(create);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The create result could not be confirmed. Review Scheduled Messages before creating it again."
        );
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(createCanary);
        expect(document.body).not.toHaveTextContent(listCanary);
        expect(dialog).toBeInTheDocument();
        expect(form).toHaveAttribute("aria-busy", "false");
        expect(create).toBeDisabled();
        expect(cancel).toBeEnabled();
        expect(guidInput).toHaveValue("+15551230000");
        expect(messageInput).toHaveValue("Unconfirmed create");
        expect(screen.queryByText("Unconfirmed create")).not.toBeInTheDocument();
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(
            requestMock.mock.calls.filter(call => call[0] === "GET" && call[1] === "/api/v1/scheduled-message")
        ).toHaveLength(2);
        fireEvent.submit(form);
        expect(
            requestMock.mock.calls.filter(call => call[0] === "POST" && call[1] === "/api/v1/scheduled-message")
        ).toHaveLength(1);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(cancel);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    }, 15000);

    test("ignores a list GET that began before a confirmed create", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        let resolveList!: () => void;
        listGate = new Promise<void>(resolve => {
            resolveList = resolve;
        });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh List" }));
        await waitFor(() =>
            expect(
                requestMock.mock.calls.filter(call => call[0] === "GET" && call[1] === "/api/v1/scheduled-message")
            ).toHaveLength(2)
        );
        await waitFor(() =>
            expect(
                screen.queryByRole("menuitem", {
                    name: "Create New"
                })
            ).not.toBeInTheDocument()
        );
        // The in-flight refresh captured its two-row snapshot. New requests should not share its gate.
        listGate = null;

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Create New" }));
        await screen.findByRole("dialog", { name: "Schedule a Message" });
        await userEvent.type(screen.getByLabelText("Phone Number / Chat GUID"), "+15551230000");
        await userEvent.type(screen.getByLabelText("Message"), "Survives stale refresh");
        fireEvent.change(screen.getByLabelText("Scheduled For"), {
            target: { value: "2099-07-01T10:30" }
        });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(await screen.findByText("Survives stale refresh")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (3)")).toBeInTheDocument();
        await act(async () => resolveList());

        expect(screen.getByText("Survives stale refresh")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (3)")).toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            description: "Successfully created Scheduled message!"
        });
        expect(showSuccessToast).not.toHaveBeenCalledWith({
            id: "scheduledMessages",
            description: "Successfully refreshed Scheduled Messages!"
        });
        expect(showErrorToast).not.toHaveBeenCalled();
    }, 15000);

    test("edits a pending row through PUT and replaces local state only after success", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Edit scheduled message Pending hello" }));
        const messageInput = await screen.findByLabelText("Message");
        expect(screen.getByRole("dialog", { name: "Edit Scheduled Message" })).toBeInTheDocument();
        expect(messageInput).toHaveValue("Pending hello");
        await userEvent.clear(messageInput);
        await userEvent.type(messageInput, "Edited pending hello");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText("Edited pending hello")).toBeInTheDocument();
        expect(screen.queryByText("Pending hello")).not.toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledWith(
            "PUT",
            `/api/v1/scheduled-message/${UUID_ONE}`,
            expect.objectContaining({
                chatGuid: "iMessage;-;+15550001111",
                text: "Edited pending hello",
                schedule: { type: "once" }
            })
        );
        const putBody = requestMock.mock.calls.find(call => call[0] === "PUT")?.[2] as Record<string, unknown>;
        expect(putBody).not.toHaveProperty("id");
        expect(putBody).not.toHaveProperty("method");
        expect(showSuccessToast).toHaveBeenCalledWith({
            description: "Successfully updated Scheduled message!"
        });
    }, 15000);

    test("removes attachment metadata from local state only after paired-null PUT succeeds", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        await userEvent.click(screen.getByRole("button", { name: "Edit scheduled message Pending hello" }));
        await userEvent.click(
            await screen.findByRole("button", {
                name: "Remove existing attachment existing.png"
            })
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() =>
            expect(
                screen.queryByRole("dialog", {
                    name: "Edit Scheduled Message"
                })
            ).not.toBeInTheDocument()
        );
        expect(requestMock).toHaveBeenCalledWith(
            "PUT",
            `/api/v1/scheduled-message/${UUID_ONE}`,
            expect.objectContaining({ attachmentName: null, attachmentData: null })
        );
        expect(serverMessages[0].attachmentName).toBeUndefined();
    }, 15000);

    test("a failed edit keeps the original row and dialog open with truthful errors", async () => {
        updateFailure = new ApiError("The scheduled message is currently being sent.", 409, "in_flight");
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Edit scheduled message Pending hello" }));
        const messageInput = await screen.findByLabelText("Message");
        await userEvent.clear(messageInput);
        await userEvent.type(messageInput, "Should not appear");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not save: The scheduled message is currently being sent."
        );
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.queryByText("Should not appear")).not.toBeInTheDocument();
        expect(screen.getByRole("dialog", { name: "Edit Scheduled Message" })).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Could not update scheduled message: The scheduled message is currently being sent."
        });
        expect(showSuccessToast).not.toHaveBeenCalled();
    }, 15000);

    test("loads a photo row the phone scheduled with the narrow-attachment method", async () => {
        serverMessages = [{ ...makeMessages()[0], method: "narrow-attachment", attachmentName: "photo.jpg" }];
        renderWithProviders(<ScheduledMessagesLayout />);

        expect(await screen.findByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("narrow-attachment")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (1)")).toBeInTheDocument();
        expect(screen.queryByText("Scheduled messages could not be loaded. Try again.")).not.toBeInTheDocument();
    });

    test("editing a narrow-attachment row shows the daemon's refusal and keeps the row", async () => {
        serverMessages = [{ ...makeMessages()[0], method: "narrow-attachment", attachmentName: "photo.jpg" }];
        // The daemon refuses every edit of a narrow-attachment row with this 400.
        updateFailure = new ApiError("scheduled attachments cannot be edited", 400, "invalid_scheduled_message");
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Edit scheduled message Pending hello" }));
        await userEvent.click(await screen.findByRole("button", { name: "Remove existing attachment photo.jpg" }));
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not save: scheduled attachments cannot be edited"
        );
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByRole("dialog", { name: "Edit Scheduled Message" })).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Could not update scheduled message: scheduled attachments cannot be edited"
        });
        expect(showSuccessToast).not.toHaveBeenCalled();
    }, 15000);

    test("deletes one row with its complete UUID", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");

        await userEvent.click(screen.getByRole("button", { name: "Delete scheduled message Pending hello" }));
        await screen.findByRole("dialog", { name: "Delete scheduled message?" });
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        await waitFor(() => expect(screen.queryByText("Pending hello")).not.toBeInTheDocument());
        expect(requestMock).toHaveBeenCalledWith("DELETE", `/api/v1/scheduled-message/${UUID_ONE}`);
        expect(screen.getByText("Scheduled Messages (1)")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Manage" })).toHaveFocus();
    });

    test("paginates scheduled messages without losing the full count", async () => {
        serverMessages = Array.from({ length: 26 }, (_, index): ScheduledMessageV1 => ({
            id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
            chatGuid: `iMessage;-;+1555000${String(index + 1).padStart(4, "0")}`,
            text: `Scheduled page item ${index + 1}`,
            scheduledFor: Date.parse("2099-06-01T12:00:00Z") + index,
            status: "pending"
        }));
        renderWithProviders(<ScheduledMessagesLayout />);

        expect(await screen.findByText("Scheduled page item 1")).toBeInTheDocument();
        expect(screen.queryByText("Scheduled page item 26")).not.toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (26)")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "2" }));

        expect(await screen.findByText("Scheduled page item 26")).toBeInTheDocument();
        expect(screen.queryByText("Scheduled page item 1")).not.toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (26)")).toBeInTheDocument();
    });

    test("a delete the daemon cannot confirm keeps the row and never shows success", async () => {
        contractViolationIds.add(UUID_ONE);
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Delete scheduled message Pending hello" }));
        await screen.findByRole("dialog", { name: "Delete scheduled message?" });
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalled());
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Could not delete scheduled message: operation returned an invalid response"
        });
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("keeps Delete All pending and retains the list until the exact result arrives", async () => {
        let resolveDeleteAll!: () => void;
        deleteAllGate = new Promise<void>(resolve => {
            resolveDeleteAll = resolve;
        });
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Delete All"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        act(() => {
            accept.click();
            accept.click();
        });

        await waitFor(() => expect(requestMock).toHaveBeenCalledWith("DELETE", "/api/v1/scheduled-message"));
        expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(1);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(1);
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();

        await act(async () => resolveDeleteAll());

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(screen.getByText(/have not scheduled any messages/i)).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (0)")).toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            description: "Successfully deleted all Scheduled messages!"
        });
    });

    test("a hostile Delete All failure reconciles quietly in the dialog and allows retry", async () => {
        const privateCanary = "token=DELETE_ALL_CANARY /Users/alice/private/schedule.db";
        deleteAllFailure = new Error(privateCanary);
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Delete All"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The delete-all result could not be confirmed. Review the current list and try again if needed."
        );
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(requestMock.mock.calls.filter(call => call[0] === "GET")).toHaveLength(2);

        deleteAllFailure = null;
        await userEvent.click(accept);

        await waitFor(() => expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(2));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(screen.getByText(/have not scheduled any messages/i)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            description: "Successfully deleted all Scheduled messages!"
        });
    });

    test("preserves the last confirmed list when Delete All and its reconciliation both fail", async () => {
        const deleteCanary = "token=DELETE_ALL_CANARY /Users/alice/private/schedule.db";
        const listCanary = "token=RECONCILE_CANARY /Users/alice/private/schedule.db";
        deleteAllFailure = new Error(deleteCanary);
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        listFailure = new Error(listCanary);
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Delete All"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The delete-all result could not be confirmed. Review the current list and try again if needed."
        );
        expect(alert).toHaveFocus();
        expect(dialog).toBeInTheDocument();
        expect(accept).toBeEnabled();
        expect(screen.getByText("Pending hello")).toBeInTheDocument();
        expect(screen.getByText("Weekly note")).toBeInTheDocument();
        expect(screen.getByText("Scheduled Messages (2)")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(deleteCanary);
        expect(document.body).not.toHaveTextContent(listCanary);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(requestMock.mock.calls.filter(call => call[0] === "GET")).toHaveLength(2);
    });

    test("a failed load reports an error instead of claiming the schedule is empty", async () => {
        const privateCanary = "password=LOAD_CANARY /Users/alice/private/schedule.db";
        listFailure = new Error(privateCanary);
        renderWithProviders(<ScheduledMessagesLayout />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Scheduled messages could not be loaded. Try again.");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).not.toHaveTextContent(privateCanary);
        expect(alert).not.toHaveFocus();
        expect(screen.queryByText(/have not scheduled any messages/i)).not.toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Scheduled messages could not be loaded. Try again."
        });
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(privateCanary);
    });

    test("focuses a failed menu refresh after close and preserves retry and Escape focus", async () => {
        renderWithProviders(<ScheduledMessagesLayout />);
        await screen.findByText("Pending hello");
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();
        const privateCanary = "token=REFRESH_CANARY /Users/alice/private/schedule.db";
        listFailure = new Error(privateCanary);

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh List" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Scheduled messages could not be loaded. Try again.");
        await waitFor(() => expect(screen.queryByRole("menuitem")).not.toBeInTheDocument());
        await waitFor(() => expect(alert).toHaveFocus());
        expect(alert).not.toHaveTextContent(privateCanary);
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Scheduled messages could not be loaded. Try again."
        });
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(privateCanary);
        expect(showSuccessToast).not.toHaveBeenCalled();

        const updateHandler = onEventMock.mock.calls.find(call => call[0] === "scheduled-message-update")?.[1] as
            (() => void) | undefined;
        expect(updateHandler).toBeTypeOf("function");
        act(() => updateHandler?.());

        await waitFor(() => expect(manage).toHaveFocus());
        expect(await screen.findByRole("alert")).not.toHaveFocus();

        listFailure = null;
        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh List" }));

        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(showSuccessToast).toHaveBeenCalledTimes(1);

        await userEvent.keyboard("{Enter}");
        const refresh = await screen.findByRole("menuitem", { name: "Refresh List" });
        refresh.focus();
        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(refresh).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });
});
