import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// testUtils transitively loads lib/apiClient (slice -> IpcUtils). Mock it so importing
// never touches the network/socket at module load.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { ScheduledMessagesTable } from "./ScheduledMessagesTable";
import type { ScheduledMessageItem } from "./ScheduledMessagesTable";

afterEach(cleanup);

const makeMessages = (): ScheduledMessageItem[] => [
    {
        id: "3",
        type: "send-message",
        payload: { chatGuid: "iMessage;-;+15550001111", message: "Pending one-time hello", method: "private-api" },
        scheduledFor: new Date("2024-06-01T12:00:00Z").getTime(),
        schedule: { type: "once" },
        status: "pending"
    },
    {
        id: "7",
        type: "send-message",
        payload: { chatGuid: "iMessage;-;+15552223333", message: "Recurring weekly note", method: "private-api" },
        scheduledFor: new Date("2024-06-02T12:00:00Z").getTime(),
        schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
        // "sent" is the real backend status (ScheduledMessageStatus). The table's status map used
        // to only know upstream's "complete", so a genuinely-sent message crashed the whole table.
        status: "sent",
        sentAt: new Date("2024-06-02T12:01:00Z").getTime()
    }
];

describe("ScheduledMessagesTable", () => {
    test("renders a row per scheduled message with its message text and type", () => {
        renderWithProviders(<ScheduledMessagesTable messages={makeMessages()} />);

        expect(screen.getByText("Pending one-time hello")).toBeInTheDocument();
        expect(screen.getByText("Recurring weekly note")).toBeInTheDocument();
        expect(screen.getAllByText("send-message")).toHaveLength(2);
        // one-time vs recurring schedule-type labels
        expect(screen.getByText("one-time")).toBeInTheDocument();
        expect(screen.getByText("recurring")).toBeInTheDocument();
    });

    test("clicking a row's delete cell calls onDelete with the numeric id", async () => {
        const onDelete = vi.fn();
        renderWithProviders(<ScheduledMessagesTable messages={makeMessages()} onDelete={onDelete} />);

        const row = screen.getByText("Pending one-time hello").closest("tr") as HTMLElement;
        // The delete action lives in the last cell (BsTrash icon).
        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[cells.length - 1]);

        expect(onDelete).toHaveBeenCalledWith(3);
    });

    // NOTE: the error-status path (label = item.error) only changes a Mantine Tooltip's
    // label, which renders via floating-ui on hover and does not mount in jsdom — so that
    // one branch is intentionally left uncovered rather than asserted with a flaky hover.

    test("renders every backend status (pending/sending/sent/failed) without crashing", () => {
        const statuses = ["pending", "sending", "sent", "failed", "some-future-status"];
        const messages: ScheduledMessageItem[] = statuses.map((status, i) => ({
            id: String(i),
            type: "send-message",
            payload: { chatGuid: "iMessage;-;+1555", message: `msg-${status}`, method: "private-api" },
            scheduledFor: Date.now(),
            schedule: { type: "once" },
            status
        }));
        // Before the fix, statusMap[status].icon threw a TypeError for sending/sent/failed and
        // took the whole table down. Now each row renders (unknown statuses fall back gracefully).
        // Rendering ALL five rows proves the fix: before, statusMap[status].icon threw for
        // sending/sent/failed and took the whole table down, so not a single row would appear.
        renderWithProviders(<ScheduledMessagesTable messages={messages} />);
        for (const status of statuses) {
            expect(screen.getByText(`msg-${status}`)).toBeInTheDocument();
        }
        // A status icon (span) renders for every row — none fell through to a crash.
        expect(screen.getAllByRole("row")).toHaveLength(statuses.length + 1); // + header row
    });

    test("does not call onDelete for a row whose id is null", async () => {
        const onDelete = vi.fn();
        const messages: ScheduledMessageItem[] = [
            {
                id: null,
                type: "send-message",
                payload: { chatGuid: "iMessage;-;+15550001111", message: "No-id draft", method: "private-api" },
                scheduledFor: new Date("2024-06-01T12:00:00Z").getTime(),
                schedule: { type: "once" },
                status: "pending"
            }
        ];
        renderWithProviders(<ScheduledMessagesTable messages={messages} onDelete={onDelete} />);

        const row = screen.getByText("No-id draft").closest("tr") as HTMLElement;
        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[cells.length - 1]);

        // The `onDelete && item.id` guard must skip null-id rows; without it
        // Number.parseInt(null) -> NaN would be handed to onDelete.
        expect(onDelete).not.toHaveBeenCalled();
    });

    test("renders without onDelete without crashing when the delete cell is clicked", async () => {
        renderWithProviders(<ScheduledMessagesTable messages={makeMessages()} />);
        const row = screen.getByText("Recurring weekly note").closest("tr") as HTMLElement;
        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[cells.length - 1]);
        // No onDelete provided -> click is a no-op, row still present.
        expect(screen.getByText("Recurring weekly note")).toBeInTheDocument();
    });
});
