import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent } from "../../../test/testUtils";
import type { ScheduledMessage } from "../../utils/ScheduledMessagesApi";
import { ScheduledMessagesTable } from "./ScheduledMessagesTable";

afterEach(cleanup);

const UUID_ONE = "2bf87e43-3cf5-472d-9ba7-c4f3a3c82a01";
const UUID_TWO = "880475cf-208d-41ec-b6dc-06eaf753940a";

const makeMessages = (): ScheduledMessage[] => [
    {
        id: UUID_ONE,
        chatGuid: "iMessage;-;+15550001111",
        text: "Pending one-time hello",
        scheduledFor: Date.parse("2099-06-01T12:00:00Z"),
        status: "pending",
        method: "private-api"
        // schedule is deliberately absent: the wire contract treats that as one-time.
    },
    {
        id: UUID_TWO,
        chatGuid: "iMessage;-;+15552223333",
        text: "Recurring weekly note",
        scheduledFor: Date.parse("2099-06-02T12:00:00Z"),
        schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
        status: "sent",
        sentAt: Date.parse("2099-06-02T12:01:00Z")
    }
];

describe("ScheduledMessagesTable", () => {
    test("renders flat daemon DTO fields and safely defaults an omitted schedule to one-time", () => {
        renderWithProviders(<ScheduledMessagesTable messages={makeMessages()} />);

        const scrollRegion = screen.getByRole("region", { name: "Scheduled messages table" });
        expect(scrollRegion).toHaveAttribute("tabindex", "0");
        expect(screen.getByText("Scheduled messages and their delivery status")).toBeInTheDocument();
        expect(screen.getByText("Pending one-time hello")).toBeInTheDocument();
        expect(screen.getByText("Recurring weekly note")).toBeInTheDocument();
        expect(screen.getByText("private-api")).toBeInTheDocument();
        expect(screen.getByText("default")).toBeInTheDocument();
        expect(screen.getByText("one-time")).toBeInTheDocument();
        expect(screen.getByText("recurring")).toBeInTheDocument();
        expect(screen.getByText(`To: ${makeMessages()[0].chatGuid}`)).toBeVisible();
        expect(screen.getByText("Sends once")).toBeVisible();
        expect(screen.getByText("Every 2 Week(s)")).toBeVisible();
        expect(screen.getByText("Pending")).toBeVisible();
        expect(screen.getByText("Sent")).toBeVisible();
        expect(screen.getByText(/^Sent at /)).toBeVisible();
    });

    test("passes the complete string UUID to delete without numeric coercion", async () => {
        const onDelete = vi.fn();
        renderWithProviders(<ScheduledMessagesTable messages={makeMessages()} onDelete={onDelete} />);

        await userEvent.click(
            screen.getByRole("button", { name: "Delete scheduled message Pending one-time hello" })
        );

        expect(onDelete).toHaveBeenCalledOnce();
        expect(onDelete).toHaveBeenCalledWith(UUID_ONE);
    });

    test("offers edit only for pending rows and passes the complete flat record", async () => {
        const onEdit = vi.fn();
        const messages: ScheduledMessage[] = [
            ...makeMessages(),
            {
                ...makeMessages()[0],
                id: "sending-id",
                text: "Sending now",
                status: "sending"
            },
            {
                ...makeMessages()[0],
                id: "failed-id",
                text: "Failed earlier",
                status: "failed"
            }
        ];
        renderWithProviders(<ScheduledMessagesTable messages={messages} onEdit={onEdit} />);

        await userEvent.click(
            screen.getByRole("button", { name: "Edit scheduled message Pending one-time hello" })
        );

        expect(onEdit).toHaveBeenCalledOnce();
        expect(onEdit).toHaveBeenCalledWith(messages[0]);
        expect(screen.queryByRole("button", {
            name: "Edit scheduled message Recurring weekly note"
        })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", {
            name: "Edit scheduled message Sending now"
        })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", {
            name: "Edit scheduled message Failed earlier"
        })).not.toBeInTheDocument();
    });

    test("renders every current backend status without crashing", () => {
        const statuses: ScheduledMessage["status"][] = ["pending", "sending", "sent", "failed"];
        const messages: ScheduledMessage[] = statuses.map((status, index) => ({
            id: `uuid-${index}`,
            chatGuid: "iMessage;-;+1555",
            text: `msg-${status}`,
            scheduledFor: Date.parse("2099-06-01T12:00:00Z"),
            status
        }));

        renderWithProviders(<ScheduledMessagesTable messages={messages} />);
        for (const status of statuses) expect(screen.getByText(`msg-${status}`)).toBeInTheDocument();
        expect(screen.getAllByRole("row")).toHaveLength(statuses.length + 1);
    });

    test("renders an attachment-only row from the response metadata", () => {
        const attachment: ScheduledMessage = {
            id: UUID_ONE,
            chatGuid: "iMessage;-;+1555",
            text: "",
            scheduledFor: Date.parse("2099-06-01T12:00:00Z"),
            status: "pending",
            attachmentName: "photo.png"
        };
        renderWithProviders(<ScheduledMessagesTable messages={[attachment]} />);
        expect(screen.getByText("📎 photo.png")).toBeInTheDocument();
    });

    test("renders a failure status and its daemon error as visible text", () => {
        const failed: ScheduledMessage = {
            id: UUID_ONE,
            chatGuid: "iMessage;-;+1555",
            text: "Could not send",
            scheduledFor: Date.parse("2099-06-01T12:00:00Z"),
            status: "failed",
            error: "Messages permission denied"
        };
        renderWithProviders(<ScheduledMessagesTable messages={[failed]} />);

        expect(screen.getByText("Failed")).toBeVisible();
        expect(screen.getByText("Messages permission denied")).toBeVisible();
    });
});
