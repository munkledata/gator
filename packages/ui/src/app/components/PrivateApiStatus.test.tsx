import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, waitFor, cleanup } from "../../test/testUtils";

// The component fetches the helper connection status over IPC on mount and then polls
// it on an interval. Mock the single IPC helper it uses.
vi.mock("../utils/IpcUtils", () => ({
    getPrivateApiStatus: vi.fn()
}));

import { getPrivateApiStatus } from "../utils/IpcUtils";
import { PrivateApiStatus } from "./PrivateApiStatus";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPrivateApiStatus).mockResolvedValue({ connected: false, ft_connected: false });
});

describe("PrivateApiStatus", () => {
    test("shows Yes/No per connection flag once the status loads", async () => {
        vi.mocked(getPrivateApiStatus).mockResolvedValue({ connected: true, ft_connected: false });
        renderWithProviders(<PrivateApiStatus />);

        // Messages row -> Yes, FaceTime row -> No.
        expect(await screen.findByText("Yes")).toBeInTheDocument();
        expect(screen.getByText("No")).toBeInTheDocument();
    });

    test("shows '...' for both rows while the status is still null", async () => {
        // Resolving null leaves status null, so both rows stay neutral.
        vi.mocked(getPrivateApiStatus).mockResolvedValue(null as never);
        renderWithProviders(<PrivateApiStatus />);

        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalled());
        expect(screen.getAllByText("...")).toHaveLength(2);
    });

    test("keeps the last-known status when a fetch rejects", async () => {
        // First load succeeds and shows Yes for both rows.
        vi.mocked(getPrivateApiStatus).mockResolvedValue({ connected: true, ft_connected: true });
        renderWithProviders(<PrivateApiStatus />);
        await waitFor(() => expect(screen.getAllByText("Yes")).toHaveLength(2));

        // The next fetch rejects; the catch handler must preserve the prior status
        // instead of clearing it back to "..." or flipping it to "No".
        vi.mocked(getPrivateApiStatus).mockRejectedValue(new Error("ipc hiccup"));
        const icon = document.querySelector("svg");
        icon?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalledTimes(2));
        // Last-known Yes/Yes persists across the rejection.
        expect(screen.getAllByText("Yes")).toHaveLength(2);
        expect(screen.queryAllByText("...")).toHaveLength(0);
        expect(screen.queryByText("No")).not.toBeInTheDocument();
    });

    test("renders 'No' for flags missing from the resolved status object", async () => {
        // A truthy-but-partial object (no connected/ft_connected keys) must coalesce
        // the missing flags to "No" via `?? false`, not stay "..." or crash.
        vi.mocked(getPrivateApiStatus).mockResolvedValue({} as never);
        renderWithProviders(<PrivateApiStatus />);

        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalled());
        expect(await screen.findAllByText("No")).toHaveLength(2);
        expect(screen.queryAllByText("...")).toHaveLength(0);
    });

    test("clicking the refresh icon re-fetches the status", async () => {
        renderWithProviders(<PrivateApiStatus />);
        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalledTimes(1));

        await userEvent.click(screen.getByText("Private API Status"));
        // The refresh icon lives next to the title; click it directly.
        const icon = document.querySelector("svg");
        icon?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalledTimes(2));
    });

    test("polls the status again after the interval elapses", async () => {
        vi.useFakeTimers();
        vi.mocked(getPrivateApiStatus).mockResolvedValue({ connected: true, ft_connected: true });
        try {
            renderWithProviders(<PrivateApiStatus />);
            // Mount fires the first (manual) fetch.
            expect(getPrivateApiStatus).toHaveBeenCalledTimes(1);

            // Advancing past the 5s poll interval triggers a background (non-manual) fetch.
            await vi.advanceTimersByTimeAsync(5000);
            expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});
