import React from "react";
import { describe, test, expect, vi, afterEach, beforeEach } from "vitest";
import { renderWithProviders, screen, waitFor, fireEvent, userEvent, cleanup } from "../../../test/testUtils";

// ScheduledMessageDialog imports `invoke` from lib/apiClient directly and calls
// invoke('get-chats') on mount. Mock the module so nothing hits the network; each
// test can set what get-chats resolves to.
const invokeMock = vi.fn().mockResolvedValue([]);
vi.mock("lib/apiClient", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { ScheduledMessageDialog } from "./ScheduledMessageDialog";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([]);
});

const makeRef = () => React.createRef<HTMLElement>();

// chatGuid input's label htmlFor is wrong (points at the message field), so query by id.
const getGuidInput = () => document.getElementById("chatGuid") as HTMLInputElement;
const getMessageInput = () => screen.getByPlaceholderText("Good morning :)");
const getDateInput = () => screen.getByLabelText("Scheduled For");

const setup = (props: Partial<React.ComponentProps<typeof ScheduledMessageDialog>> = {}) => {
    const onCreate = vi.fn();
    const onClose = vi.fn();
    renderWithProviders(
        <ScheduledMessageDialog
            isOpen
            modalRef={makeRef()}
            onClose={onClose}
            onCreate={onCreate}
            {...props}
        />
    );
    return { onCreate, onClose };
};

describe("ScheduledMessageDialog", () => {
    test("renders the heading and requests chats on mount", async () => {
        setup();
        expect(screen.getByText("Schedule a Message")).toBeInTheDocument();
        await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get-chats"));
    });

    test("requires a chat GUID before anything else", async () => {
        const { onCreate } = setup();

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(
            screen.getByText("Please enter a phone number or chat GUID!")
        ).toBeInTheDocument();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("requires a message or an attachment once a GUID is entered", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(screen.getByText("Please enter a message or attach a file!")).toBeInTheDocument();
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
        expect(item.id).toBeNull();
        expect(item.type).toBe("send-message");
        // DM guids without ';-;' get the iMessage service prefix added.
        expect(item.payload.chatGuid).toBe("iMessage;-;+15551234567");
        expect(item.payload.message).toBe("Good morning");
        expect(item.payload.method).toBe("apple-script");
        expect(item.scheduledFor).toBe(new Date("2099-06-15T10:30").getTime());
        expect(item.schedule.type).toBe("once");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("uses the private-api send method when Private API is enabled", async () => {
        const onCreate = vi.fn();
        renderWithProviders(
            <ScheduledMessageDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                onCreate={onCreate}
            />,
            { preloadedState: { config: { enable_private_api: true } } }
        );

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate.mock.calls[0][0].payload.method).toBe("private-api");
    });

    test("does not re-prefix a guid that already contains a service separator", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "iMessage;-;chat9999");
        await userEvent.type(getMessageInput(), "Hey");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate.mock.calls[0][0].payload.chatGuid).toBe("iMessage;-;chat9999");
    });

    test("lets the user schedule against a group chat loaded from get-chats", async () => {
        invokeMock.mockResolvedValue([
            {
                guid: "iMessage;-;chat123",
                style: 43,
                displayName: "Family",
                participants: []
            }
        ]);
        const { onCreate } = setup();

        // Wait for the async get-chats to populate group options.
        await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get-chats"));

        // Switch to the Group Chat radio, which swaps the GUID input for a group Select.
        await userEvent.click(screen.getByRole("radio", { name: "Group Chat" }));

        // Open the group Select (empty placeholder) and choose the loaded group.
        const groupSelect = screen.getByText("Select Group Chat").parentElement
            ?.querySelector("input") as HTMLInputElement;
        await userEvent.click(groupSelect);
        await userEvent.click(await screen.findByText("Family"));

        await userEvent.type(getMessageInput(), "Group hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // Group guids are used verbatim (no dm prefixing).
        expect(onCreate.mock.calls[0][0].payload.chatGuid).toBe("iMessage;-;chat123");
    }, 15000);

    test("creates a recurring schedule with interval details", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Recurring hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        // Change Schedule Type to Recurring, which reveals the interval fields.
        await userEvent.click(screen.getByDisplayValue("One-Time"));
        await userEvent.click(await screen.findByText("Recurring"));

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

        await userEvent.click(screen.getByDisplayValue("One-Time"));
        await userEvent.click(await screen.findByText("Recurring"));

        const intervalInput = screen.getByLabelText("Every");
        await userEvent.clear(intervalInput);
        await userEvent.type(intervalInput, "0");

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // 0 is falsy -> "Please enter a valid interval!" branch.
        expect(screen.getByText("Please enter a valid interval!")).toBeInTheDocument();
        expect(onCreate).not.toHaveBeenCalled();
    }, 15000);

    test("rejects a negative interval with 'Interval must be > 0!' when recurring", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        await userEvent.type(getMessageInput(), "Recurring hi");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        await userEvent.click(screen.getByDisplayValue("One-Time"));
        await userEvent.click(await screen.findByText("Recurring"));

        const intervalInput = screen.getByLabelText("Every");
        // Number inputs can swallow keystroke-typed "-", so set the value directly;
        // the component's onChange runs Number.parseInt on it either way.
        fireEvent.change(intervalInput, { target: { value: "-1" } });

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        // -1 is truthy but < 1 -> the "else if (interval < 1)" branch, distinct
        // from the falsy-0 case above. This is the only value that reaches it.
        expect(screen.getByText("Interval must be > 0!")).toBeInTheDocument();
        expect(onCreate).not.toHaveBeenCalled();
    }, 15000);

    test("attaching a file lets you schedule with no message, carrying the attachment in the payload (#557)", async () => {
        const { onCreate } = setup();

        await userEvent.type(getGuidInput(), "+15551234567");
        fireEvent.change(getDateInput(), { target: { value: "2099-06-15T10:30" } });

        // Pick a file — base64 is read via FileReader, then "Attached: <name>" renders once both are set.
        const file = new File(["hello"], "photo.png", { type: "image/png" });
        const fileInput = screen.getByTestId("Choose a file to attach") as HTMLInputElement;
        fireEvent.change(fileInput, { target: { files: [file] } });
        await screen.findByText("Attached: photo.png");

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate).toHaveBeenCalledTimes(1);
        const payload = onCreate.mock.calls[0][0].payload;
        expect(payload.attachmentName).toBe("photo.png");
        expect(payload.attachmentData).toBe("aGVsbG8="); // base64 of "hello"
        // Scheduled with an attachment and no text — the message-required guard is relaxed.
        expect(payload.message).toBe("");
    }, 15000);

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
