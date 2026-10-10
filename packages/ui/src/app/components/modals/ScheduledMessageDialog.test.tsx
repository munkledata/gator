import React from "react";
import { describe, test, expect, vi, afterEach, beforeEach } from "vitest";
import { renderWithProviders, screen, waitFor, fireEvent, userEvent, cleanup } from "../../../test/testUtils";
import type { ScheduledMessage } from "../../utils/ScheduledMessagesApi";

const requestMock = vi.fn().mockResolvedValue({ chats: [] });
vi.mock("lib/apiClient", () => ({
    ApiError: class ApiError extends Error {
        constructor(
            message: string,
            readonly status: number,
            readonly type?: string
        ) {
            super(message);
            this.name = "ApiError";
        }
    },
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: (...args: unknown[]) => requestMock(...args) }
}));

import { ApiError } from "lib/apiClient";
import { ScheduledMessageDialog } from "./ScheduledMessageDialog";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});
beforeEach(() => {
    requestMock.mockReset();
    requestMock.mockResolvedValue({ chats: [] });
});

const makeRef = () => React.createRef<HTMLElement>();

const getGuidInput = () => screen.getByLabelText("Phone Number / Chat GUID");
const getMessageInput = () => screen.getByPlaceholderText("Good morning :)");
const getDateInput = () => screen.getByLabelText("Scheduled For");
const getSelectInput = (name: string) => screen.getByRole("combobox", { name });
const expectSingleAlert = (message: string): void => {
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(message);
};

const editableMessage = (overrides: Partial<ScheduledMessage> = {}): ScheduledMessage => ({
    id: "2bf87e43-3cf5-472d-9ba7-c4f3a3c82a01",
    chatGuid: "iMessage;-;+15551234567",
    text: "Original message",
    scheduledFor: new Date("2099-06-15T10:30").getTime(),
    schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
    status: "pending",
    method: "apple-script",
    attachmentName: "existing.png",
    ...overrides
});

const setup = (props: Partial<React.ComponentProps<typeof ScheduledMessageDialog>> = {}, privateApi = false) => {
    const onCreate = vi.fn();
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    renderWithProviders(
        <ScheduledMessageDialog
            isOpen
            modalRef={makeRef()}
            onClose={onClose}
            onCreate={onCreate}
            onUpdate={onUpdate}
            {...props}
        />,
        privateApi ? { preloadedState: { config: { enable_private_api: true } } } : undefined
    );
    return { onCreate, onUpdate, onClose };
};

describe("ScheduledMessageDialog", () => {
    test("renders an accessible title and labels, then requests hydrated chats", async () => {
        setup();
        expect(screen.getByRole("dialog", { name: "Schedule a Message" })).toBeInTheDocument();
        expect(screen.getByRole("radiogroup", { name: "Recipient type" })).toBeInTheDocument();
        expect(getGuidInput()).toBeInTheDocument();
        expect(screen.getByLabelText("Message")).toBeInTheDocument();
        expect(getSelectInput("Schedule Type")).toBeInTheDocument();
        expect(getDateInput()).toBeInTheDocument();
        await waitFor(() =>
            expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/chat/query", { with: ["participants"] })
        );
    });

    test("finite schedule controls are native selects with exact wire values", async () => {
        setup();

        const scheduleType = getSelectInput("Schedule Type");
        expect(scheduleType.tagName).toBe("SELECT");
        await userEvent.selectOptions(scheduleType, "recurring");
        expect(scheduleType).toHaveValue("recurring");

        const intervalUnit = getSelectInput("Interval unit");
        expect(intervalUnit.tagName).toBe("SELECT");
        await userEvent.selectOptions(intervalUnit, "weekly");
        expect(intervalUnit).toHaveValue("weekly");

        for (const select of [scheduleType, intervalUnit]) {
            select.append(new Option("Unsupported", "unsupported"));
            await userEvent.selectOptions(select, "unsupported");
        }
        await userEvent.type(getMessageInput(), "rerender");
        expect(scheduleType).toHaveValue("recurring");
        expect(intervalUnit).toHaveValue("weekly");
    });

    test("prefills a pending flat record and omits fidelity it cannot safely reconstruct", async () => {
        const existing = editableMessage();
        const { onUpdate, onClose } = setup({ editingMessage: existing });

        expect(screen.getByRole("dialog", { name: "Edit Scheduled Message" })).toBeInTheDocument();
        await waitFor(() => expect(getGuidInput()).toHaveValue(existing.chatGuid));
        expect(getMessageInput()).toHaveValue(existing.text);
        expect(getSelectInput("Schedule Type")).toHaveValue("recurring");
        expect(screen.getByLabelText("Every")).toHaveValue(2);
        expect(screen.getByText(/Existing attachment: existing\.png/)).toHaveTextContent(
            "It will be kept unless you replace or remove it."
        );

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
        const [id, patch] = onUpdate.mock.calls[0];
        expect(id).toBe(existing.id);
        expect(patch).toEqual(
            expect.objectContaining({
                chatGuid: existing.chatGuid,
                text: existing.text,
                scheduledFor: existing.scheduledFor,
                schedule: { type: "recurring", interval: 2, intervalType: "weekly" }
            })
        );
        for (const preserved of [
            "id",
            "method",
            "subject",
            "effectId",
            "selectedMessageGuid",
            "partIndex",
            "attachmentName",
            "attachmentData"
        ]) {
            expect(patch).not.toHaveProperty(preserved);
        }
        expect(onClose).toHaveBeenCalledOnce();
    });

    test("removes an existing attachment only after the explicit accessible action", async () => {
        const { onUpdate } = setup({ editingMessage: editableMessage() });

        await userEvent.click(
            screen.getByRole("button", {
                name: "Remove existing attachment existing.png"
            })
        );
        expect(screen.getByRole("status")).toHaveTextContent("Existing attachment existing.png will be removed.");
        expect(
            screen.getByRole("button", {
                name: "Keep existing attachment existing.png"
            })
        ).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
        expect(onUpdate.mock.calls[0][1]).toEqual(
            expect.objectContaining({
                attachmentName: null,
                attachmentData: null
            })
        );
    });

    test("can undo removal and keep the existing attachment by omission", async () => {
        const { onUpdate } = setup({ editingMessage: editableMessage() });

        await userEvent.click(
            screen.getByRole("button", {
                name: "Remove existing attachment existing.png"
            })
        );
        await userEvent.click(
            screen.getByRole("button", {
                name: "Keep existing attachment existing.png"
            })
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
        expect(onUpdate.mock.calls[0][1]).not.toHaveProperty("attachmentName");
        expect(onUpdate.mock.calls[0][1]).not.toHaveProperty("attachmentData");
    });

    test("prevents removing the only attachment when no message would remain", async () => {
        const { onUpdate } = setup({ editingMessage: editableMessage({ text: "" }) });

        await userEvent.click(
            screen.getByRole("button", {
                name: "Remove existing attachment existing.png"
            })
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(screen.getByText("Please enter a message before removing the existing attachment!")).toBeVisible();
        expect(getMessageInput()).toHaveAccessibleDescription(
            "Please enter a message before removing the existing attachment!"
        );
        expectSingleAlert("Please enter a message before removing the existing attachment!");
        expect(onUpdate).not.toHaveBeenCalled();
    });

    test("sends an explicit one-time schedule when recurrence is turned off", async () => {
        const existing = editableMessage({ attachmentName: null });
        const { onUpdate } = setup({ editingMessage: existing });

        await userEvent.selectOptions(getSelectInput("Schedule Type"), "once");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
        expect(onUpdate.mock.calls[0][1].schedule).toEqual({ type: "once" });
    }, 15000);

    test("blocks a legacy Private API record whose retired-only options cannot be preserved", async () => {
        const { onUpdate } = setup(
            {
                editingMessage: editableMessage({
                    method: "private-api",
                    subject: "Original subject",
                    effectId: "com.apple.messages.effect.CKHappyBirthdayEffect",
                    selectedMessageGuid: "reply-guid",
                    partIndex: 1
                })
            },
            true
        );

        expect(screen.getByLabelText("Attachment (optional)")).toBeDisabled();
        expect(
            screen.getByText("Attachments cannot be replaced in this scheduling screen.")
        ).toBeVisible();
        expect(screen.queryByTestId("Choose a file to attach")).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expectSingleAlert(
            "This legacy scheduled message uses Private API-only options. " +
                "Delete it and create a new plain-text schedule."
        );
        expect(onUpdate).not.toHaveBeenCalled();
    }, 15000);

    test("keeps the edit dialog open and replaces an untrusted PUT failure", async () => {
        const rawDetail = "SCHEDULE_SAVE_REJECTION_CANARY /Users/alice/Library/Messages/chat.db token=private";
        const onUpdate = vi.fn().mockRejectedValue(rawDetail);
        const { onClose } = setup({
            editingMessage: editableMessage({ attachmentName: null }),
            onUpdate
        });

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const alert = await screen.findByRole("alert");
        expectSingleAlert("The scheduled message could not be saved. Try again.");
        expect(alert).toHaveFocus();
        const dialog = screen.getByRole("dialog", { name: "Edit Scheduled Message" });
        expect(dialog).toBeInTheDocument();
        expect(dialog).not.toHaveTextContent(rawDetail);
        await waitFor(() =>
            expect(screen.getByRole("form", { name: "Scheduled message" })).toHaveAttribute("aria-busy", "false")
        );
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
        expect(onClose).not.toHaveBeenCalled();
    });

    test("clearly disables attachments even when a stale Private API preference is enabled", () => {
        setup({}, true);

        expect(screen.getByLabelText("Attachment (optional)")).toBeDisabled();
        expect(
            screen.getByText("Attachments are not available in this scheduling screen.")
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Choose file" })).not.toBeInTheDocument();
    });

    test("does not offer a doomed replacement for an AppleScript record", () => {
        setup({ editingMessage: editableMessage({ method: "apple-script" }) }, true);

        expect(screen.getByLabelText("Attachment (optional)")).toBeDisabled();
        expect(screen.getByText("Attachments cannot be replaced for an AppleScript scheduled message.")).toBeVisible();
        expect(screen.queryByRole("button", { name: "Choose file" })).not.toBeInTheDocument();
        expect(
            screen.getByRole("button", {
                name: "Remove existing attachment existing.png"
            })
        ).toBeVisible();
    });

    test("never starts a file read after attachment creation has been retired", () => {
        const readerConstructor = vi.fn();
        class FileReaderCanary {
            constructor() {
                readerConstructor();
            }
        }
        vi.stubGlobal("FileReader", FileReaderCanary);
        setup({}, true);

        expect(screen.getByLabelText("Attachment (optional)")).toBeDisabled();
        expect(screen.queryByTestId("Choose a file to attach")).not.toBeInTheDocument();
        expect(readerConstructor).not.toHaveBeenCalled();
    });

    test("recognizes and preselects an edited hydrated group GUID", async () => {
        requestMock.mockResolvedValue({
            chats: [
                {
                    guid: "iMessage;-;group-chat",
                    chatIdentifier: "group-chat",
                    displayName: "Project Team",
                    style: 43,
                    isArchived: false,
                    groupId: "group-id",
                    participants: [
                        {
                            address: "+15550001111",
                            country: "US",
                            uncanonicalizedId: null,
                            service: "iMessage"
                        }
                    ]
                }
            ]
        });
        setup({
            editingMessage: editableMessage({
                chatGuid: "iMessage;-;group-chat",
                attachmentName: null
            })
        });

        await waitFor(() => expect(screen.getByRole("radio", { name: "Group Chat" })).toBeChecked());
        const groupSelect = getSelectInput("Select Group Chat") as HTMLSelectElement;
        expect(groupSelect).toHaveValue("iMessage;-;group-chat");
        expect(groupSelect.selectedOptions[0]).toHaveTextContent("Project Team");
        expect(screen.queryByLabelText("Phone Number / Chat GUID")).not.toBeInTheDocument();
    });

    test("requires a chat GUID before anything else", async () => {
        const { onCreate } = setup();

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(screen.getByText("Please enter a phone number or chat GUID!")).toBeInTheDocument();
        expect(getGuidInput()).toHaveAttribute("aria-invalid", "true");
        expect(getGuidInput()).toHaveAccessibleDescription("Please enter a phone number or chat GUID!");
        expectSingleAlert("Please enter a phone number or chat GUID!");
        expect(getGuidInput()).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("announces a missing group recipient and keeps the error associated with its picker", async () => {
        requestMock.mockResolvedValue({
            chats: [
                {
                    guid: "iMessage;-;group-chat",
                    chatIdentifier: "group-chat",
                    style: 43,
                    displayName: "Project Team",
                    isArchived: false,
                    groupId: "group-1",
                    participants: [
                        {
                            address: "+15550001111",
                            country: "US",
                            uncanonicalizedId: null,
                            service: "iMessage"
                        },
                        {
                            address: "+15550002222",
                            country: "US",
                            uncanonicalizedId: null,
                            service: "iMessage"
                        }
                    ]
                }
            ]
        });
        const { onCreate } = setup();

        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));
        const groupSelect = getSelectInput("Select Group Chat");
        await waitFor(() => expect(groupSelect).toBeEnabled());
        await userEvent.selectOptions(groupSelect, "iMessage;-;group-chat");
        expect(groupSelect).toHaveValue("iMessage;-;group-chat");
        groupSelect.append(new Option("Unsupported", "iMessage;-;unknown"));
        await userEvent.selectOptions(groupSelect, "iMessage;-;unknown");
        await userEvent.type(getMessageInput(), "rerender");
        expect(groupSelect).toHaveValue("iMessage;-;group-chat");
        await userEvent.selectOptions(groupSelect, "");
        expect(groupSelect).toHaveValue("");
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expectSingleAlert("Please select a group chat!");
        expect(groupSelect).toHaveAttribute("aria-invalid", "true");
        expect(groupSelect).toHaveAccessibleDescription("Please select a group chat!");
        expect(groupSelect).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("requires a message once a GUID is entered because attachment creation is retired", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(screen.getByText("Please enter a message!")).toBeInTheDocument();
        expect(getMessageInput()).toHaveAttribute("aria-invalid", "true");
        expect(getMessageInput()).toHaveAccessibleDescription("Please enter a message!");
        expectSingleAlert("Please enter a message!");
        expect(getMessageInput()).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("requires a future date", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Hello there");
        // A date in the past should be rejected.
        fireEvent.change(getDateInput(), { target: { value: "2000-01-01T10:00" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(screen.getByText("Please enter a date in the future!")).toBeInTheDocument();
        expect(getDateInput()).toHaveAttribute("aria-invalid", "true");
        expect(getDateInput()).toHaveAccessibleDescription("Please enter a date in the future!");
        expectSingleAlert("Please enter a date in the future!");
        expect(getDateInput()).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("creates a one-time DM with an iMessage-prefixed guid and future timestamp", async () => {
        const { onCreate, onClose } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Good morning");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate).toHaveBeenCalledTimes(1);
        const item = onCreate.mock.calls[0][0];
        // DM guids without ';-;' get the iMessage service prefix added.
        expect(item.chatGuid).toBe("iMessage;-;+15551234567");
        expect(item.text).toBe("Good morning");
        expect(item.method).toBe("apple-script");
        expect(item.scheduledFor).toBe(new Date("2099-06-15T10:30").getTime());
        // The real first-class API treats an omitted schedule as a one-time message.
        expect(item.schedule).toBeUndefined();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("a stale Private API preference cannot restore the retired send method", async () => {
        const onCreate = vi.fn();
        renderWithProviders(
            <ScheduledMessageDialog isOpen modalRef={makeRef()} onClose={vi.fn()} onCreate={onCreate} />,
            { preloadedState: { config: { enable_private_api: true } } }
        );

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate.mock.calls[0][0].method).toBe("apple-script");
    });

    test("does not re-prefix a guid that already contains a service separator", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "iMessage;-;chat9999");
        await userEvent.type(getMessageInput(), "Hey");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate.mock.calls[0][0].chatGuid).toBe("iMessage;-;chat9999");
    });

    test("labels an unnamed group from hydrated participant addresses and preserves its guid", async () => {
        requestMock.mockResolvedValue({
            chats: [
                {
                    guid: "iMessage;-;chat123",
                    chatIdentifier: "chat123",
                    style: 43,
                    displayName: null,
                    isArchived: false,
                    groupId: "group123",
                    participants: [
                        {
                            address: "+15550001111",
                            country: "US",
                            uncanonicalizedId: null,
                            service: "iMessage"
                        },
                        {
                            address: "+15550002222",
                            country: "US",
                            uncanonicalizedId: null,
                            service: "iMessage"
                        }
                    ]
                }
            ]
        });
        const { onCreate } = setup();

        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));
        const groupSelect = getSelectInput("Select Group Chat");
        await waitFor(() => expect(groupSelect).toBeEnabled());
        await userEvent.selectOptions(groupSelect, "iMessage;-;chat123");

        await userEvent.type(getMessageInput(), "Group hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // Group guids are used verbatim (no dm prefixing).
        expect(onCreate.mock.calls[0][0].chatGuid).toBe("iMessage;-;chat123");
    }, 15000);

    test("loads iMessage group chats while RCS conversations are cached and does not offer RCS conversations", async () => {
        const epoch = `gpe1_${"A".repeat(43)}`;
        const rcsGroup = {
            guid: `RCS;-;g1.${epoch}.Z3JvdXA`,
            providerEpoch: epoch,
            chatIdentifier: "group",
            displayName: "RCS Friends",
            style: 43,
            isArchived: false,
            groupId: "group",
            participants: [{ address: "+15550003333", country: null, uncanonicalizedId: null, service: "RCS" }]
        };
        const projectTeam = {
            guid: "iMessage;-;group-chat",
            chatIdentifier: "group-chat",
            displayName: "Project Team",
            style: 43,
            isArchived: false,
            groupId: "group-id",
            participants: [{ address: "+15550001111", country: "US", uncanonicalizedId: null, service: "iMessage" }]
        };
        requestMock.mockResolvedValue({ chats: [rcsGroup, projectTeam] });
        setup();

        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));
        const groupSelect = getSelectInput("Select Group Chat");
        await waitFor(() => expect(groupSelect).toBeEnabled());

        expect(screen.getByRole("option", { name: "Project Team" })).toBeInTheDocument();
        expect(screen.queryByRole("option", { name: "RCS Friends" })).not.toBeInTheDocument();
        expect(screen.queryByText(/Could not load group chats/)).not.toBeInTheDocument();
    });

    test("shows and associates a group-load failure instead of an empty picker", async () => {
        const rawDetail = "CHAT_LOAD_REJECTION_CANARY /Users/alice/Library/Messages/chat.db token=private";
        requestMock.mockRejectedValue(new Error(rawDetail));
        setup();

        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));

        const groupSelect = getSelectInput("Select Group Chat");
        await screen.findByRole("alert");
        expectSingleAlert("Could not load group chats. Try again.");
        expect(screen.getByRole("dialog")).not.toHaveTextContent(rawDetail);
        expect(groupSelect).toBeDisabled();
        expect(groupSelect).toHaveAttribute("aria-invalid", "true");
        expect(groupSelect).toHaveAccessibleDescription("Could not load group chats. Try again.");
    });

    test("shows a distinct empty state when the hydrated query has no groups", async () => {
        setup();

        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));

        expect(await screen.findByText("No group chats are available.")).toBeInTheDocument();
        expect(getSelectInput("Select Group Chat")).toBeDisabled();
    });

    test("creates a recurring schedule with interval details", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Recurring hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        // Change Schedule Type to Recurring, which reveals the interval fields.
        await userEvent.selectOptions(getSelectInput("Schedule Type"), "recurring");

        const intervalInput = screen.getByLabelText("Every");
        await userEvent.clear(intervalInput);
        await userEvent.type(intervalInput, "3");

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate).toHaveBeenCalledTimes(1);
        const schedule = onCreate.mock.calls[0][0].schedule;
        expect(schedule.type).toBe("recurring");
        expect(schedule.interval).toBe(3);
        expect(schedule.intervalType).toBe("hourly");
    }, 15000);

    test("rejects an interval less than 1 when recurring", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Recurring hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        await userEvent.selectOptions(getSelectInput("Schedule Type"), "recurring");

        const intervalInput = screen.getByLabelText("Every");
        await userEvent.clear(intervalInput);
        await userEvent.type(intervalInput, "0");

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // 0 is falsy -> "Please enter a valid interval!" branch.
        expect(screen.getByText("Please enter a valid interval!")).toBeInTheDocument();
        expect(intervalInput).toHaveAccessibleDescription("Please enter a valid interval!");
        expectSingleAlert("Please enter a valid interval!");
        expect(intervalInput).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    }, 15000);

    test("rejects a negative interval with 'Interval must be > 0!' when recurring", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Recurring hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        await userEvent.selectOptions(getSelectInput("Schedule Type"), "recurring");

        const intervalInput = screen.getByLabelText("Every");
        // Number inputs can swallow keystroke-typed "-", so set the value directly;
        // the component's onChange runs Number.parseInt on it either way.
        fireEvent.change(intervalInput, { target: { value: "-1" } });

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // -1 is truthy but < 1 -> the "else if (interval < 1)" branch, distinct
        // from the falsy-0 case above. This is the only value that reaches it.
        expect(screen.getByText("Interval must be > 0!")).toBeInTheDocument();
        expect(intervalInput).toHaveAccessibleDescription("Interval must be > 0!");
        expectSingleAlert("Interval must be > 0!");
        expect(intervalInput).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    }, 15000);

    test("submits from the keyboard and moves a server failure to the live alert", async () => {
        const onUpdate = vi
            .fn()
            .mockRejectedValue(new ApiError("The schedule changed on another device.", 409, "schedule_conflict"));
        setup({
            editingMessage: editableMessage({ attachmentName: null }),
            onUpdate
        });

        getMessageInput().focus();
        await userEvent.keyboard("{Enter}");

        const alert = await screen.findByRole("alert");
        expectSingleAlert("Could not save: The schedule changed on another device.");
        expect(alert).toHaveFocus();
        expect(screen.getByRole("form", { name: "Scheduled message" })).toHaveAttribute("aria-busy", "false");
    });

    test("a stale Private API preference cannot expose attachment-only creation", async () => {
        const { onCreate } = setup({}, true);

        await userEvent.type(getGuidInput(), "+15551234567");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        expect(screen.getByLabelText("Attachment (optional)")).toBeDisabled();
        expect(screen.queryByTestId("Choose a file to attach")).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expectSingleAlert("Please enter a message!");
        expect(onCreate).not.toHaveBeenCalled();
    }, 15000);

    test("traps keyboard focus and Escape closes without mutating, then restores the opener", async () => {
        const onCreate = vi.fn();
        const onUpdate = vi.fn().mockResolvedValue(undefined);

        const Harness = (): React.JSX.Element => {
            const [isOpen, setIsOpen] = React.useState(false);
            const modalRef = React.useRef<HTMLElement>(null);

            return (
                <>
                    <button type="button" onClick={() => setIsOpen(true)}>
                        Open scheduled message
                    </button>
                    <ScheduledMessageDialog
                        isOpen={isOpen}
                        modalRef={modalRef}
                        onClose={() => setIsOpen(false)}
                        onCreate={onCreate}
                        onUpdate={onUpdate}
                    />
                </>
            );
        };
        renderWithProviders(<Harness />);

        const opener = screen.getByRole("button", { name: "Open scheduled message" });
        await userEvent.click(opener);

        const firstControl = await screen.findByRole("radio", { name: "Direct Message" });
        const submit = screen.getByRole("button", { name: "Create" });
        await waitFor(() => expect(firstControl).toHaveFocus());

        submit.focus();
        await userEvent.tab();
        expect(firstControl).toHaveFocus();

        await userEvent.tab({ shift: true });
        expect(submit).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onCreate).not.toHaveBeenCalled();
        expect(onUpdate).not.toHaveBeenCalled();
    });

    test("cancel fires onCancel and closes without creating", async () => {
        const onCancel = vi.fn();
        const onCreate = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ScheduledMessageDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onCancel={onCancel}
                onCreate={onCreate}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onCreate).not.toHaveBeenCalled();
    });
});
