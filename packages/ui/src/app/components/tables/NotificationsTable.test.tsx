import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../../test/testUtils";

// testUtils transitively loads lib/apiClient (slice -> actions -> lib/apiClient). Mock it
// so importing never touches the network/socket at module load.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { NotificationsTable } from "./NotificationsTable";
import type { NotificationItem } from "../../slices/NotificationsSlice";

afterEach(cleanup);

// Covers the icon-map branches (error/warn/info) plus a bogus type that falls back to
// the warning icon, and both read + unread states.
const makeNotifications = (): NotificationItem[] => [
    { id: 1, message: "an error happened", type: "error", timestamp: new Date("2024-01-01T00:00:00Z"), read: false },
    { id: 2, message: "a warning occurred", type: "warn", timestamp: new Date("2024-01-02T00:00:00Z"), read: true },
    { id: 3, message: "some info", type: "info", timestamp: new Date("2024-01-03T00:00:00Z") },
    { id: 4, message: "unknown type row", type: "bogus", timestamp: new Date("2024-01-04T00:00:00Z"), read: false }
];

describe("NotificationsTable", () => {
    test("renders a row per notification message (including an unknown type)", () => {
        renderWithProviders(<NotificationsTable notifications={makeNotifications()} />);

        expect(screen.getByRole("region", { name: "Notifications table" }))
            .toHaveAttribute("tabindex", "0");
        expect(screen.getByText("an error happened")).toBeInTheDocument();
        expect(screen.getByText("a warning occurred")).toBeInTheDocument();
        expect(screen.getByText("some info")).toBeInTheDocument();
        expect(screen.getByText("unknown type row")).toBeInTheDocument();
    });

    test("a read notification renders an extra check icon; an unread one does not", () => {
        renderWithProviders(<NotificationsTable notifications={makeNotifications()} />);

        const readRow = screen.getByText("a warning occurred").closest("tr") as HTMLElement;
        const unreadRow = screen.getByText("an error happened").closest("tr") as HTMLElement;

        // Read row: alert icon + read check-mark icon = 2 svgs. Unread row: alert icon only.
        expect(readRow.querySelectorAll("svg").length).toBe(2);
        expect(unreadRow.querySelectorAll("svg").length).toBe(1);
        expect(readRow).toHaveTextContent("Warning");
        expect(readRow).toHaveTextContent("Read");
        expect(unreadRow).toHaveTextContent("Error");
        expect(unreadRow).toHaveTextContent("Unread");
        expect(Array.from(readRow.querySelectorAll("svg")).every(icon =>
            icon.getAttribute("aria-hidden") === "true"
        )).toBe(true);
    });

    test("renders understandable fallback text for an unknown alert type", () => {
        renderWithProviders(<NotificationsTable notifications={makeNotifications()} />);

        const row = screen.getByText("unknown type row").closest("tr") as HTMLElement;
        expect(row).toHaveTextContent("Alert");
        expect(row).toHaveTextContent("Unread");
    });

    test("renders the explanatory caption", () => {
        renderWithProviders(<NotificationsTable notifications={makeNotifications()} />);
        expect(screen.getByText(/recurring or unresolved errors may need attention/)).toBeInTheDocument();
    });
});
