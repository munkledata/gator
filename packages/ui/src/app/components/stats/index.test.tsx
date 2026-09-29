import { StrictMode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { StatsSnapshotV1 } from "@bluebubbles/protocol";
import { AdminContractViolationError } from "@bluebubbles/admin-contract";
import { act, cleanup, renderWithProviders, screen } from "../../../test/testUtils";

const { getStatisticsSnapshotMock } = vi.hoisted(() => ({
    getStatisticsSnapshotMock: vi.fn()
}));

vi.mock("lib/adminContractClient", () => ({
    adminContractClient: { getStatisticsSnapshot: getStatisticsSnapshotMock }
}));

vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return {
        ...actual,
        invoke: vi.fn(),
        onEvent: vi.fn(),
        offEvent: vi.fn(),
        apiClient: { request: vi.fn() }
    };
});

import { ApiError, apiClient } from "lib/apiClient";
import { StatBox, StatsSnapshotCards } from "./index";

const rawRequestMock = vi.mocked(apiClient.request);

const snapshot = (overrides: Partial<StatsSnapshotV1> = {}): StatsSnapshotV1 => ({
    range: "30-days",
    after: 1_786_000_000_000,
    messageCount: 1200,
    imageCount: 23,
    videoCount: 7,
    chatCount: 14,
    handleCount: 28,
    attachmentCount: 36,
    locationCount: 4,
    topGroup: "Family Chat",
    bestFriend: "Ada",
    ...overrides
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    getStatisticsSnapshotMock.mockReset();
    rawRequestMock.mockReset();
});

describe("StatBox", () => {
    test("renders strings and formats large numbers", () => {
        renderWithProviders(
            <>
                <StatBox title="Messages" text={1500} color="teal" />
                <StatBox title="Best Friend" text="Ada" color="purple" />
            </>
        );
        expect(screen.getByText("1.5k")).toBeInTheDocument();
        expect(screen.getByText("Ada")).toBeInTheDocument();
    });

    test("shows a loading placeholder while its snapshot value is absent", () => {
        const { container } = renderWithProviders(
            <StatBox title="Messages" text={null} color="teal" />
        );
        expect(screen.getByText("Messages")).toBeInTheDocument();
        expect(container.querySelector(".mantine-Skeleton-root")).toBeInTheDocument();
    });
});

describe("StatsSnapshotCards", () => {
    test("makes one first-class request and renders every card from that same response", async () => {
        getStatisticsSnapshotMock.mockResolvedValue(snapshot());
        renderWithProviders(<StatsSnapshotCards range="30-days" />);

        expect(await screen.findByText("1.2k")).toBeInTheDocument();
        expect(screen.getByText("23")).toBeInTheDocument();
        expect(screen.getByText("7")).toBeInTheDocument();
        expect(screen.getByText("14")).toBeInTheDocument();
        expect(screen.getByText("28")).toBeInTheDocument();
        expect(screen.getByText("36")).toBeInTheDocument();
        expect(screen.getByText("4")).toBeInTheDocument();
        expect(screen.getByText("Family Chat")).toBeInTheDocument();
        expect(screen.getByText("Ada")).toBeInTheDocument();
        expect(
            screen.getAllByText(
                /Total Messages|Top Group|Best Friend|Total Pictures|Total Videos|Chats|iMessage Numbers|Attachments|Locations/
            )
        ).toHaveLength(9);
        expect(screen.queryByText("Daily Messages")).not.toBeInTheDocument();
        expect(getStatisticsSnapshotMock).toHaveBeenCalledOnce();
        expect(getStatisticsSnapshotMock).toHaveBeenCalledWith("30-days");
        expect(rawRequestMock).not.toHaveBeenCalled();
    });

    test("deduplicates the development StrictMode effect into one network request", async () => {
        getStatisticsSnapshotMock.mockResolvedValue(snapshot());
        renderWithProviders(
            <StrictMode>
                <StatsSnapshotCards range="30-days" />
            </StrictMode>
        );

        expect(await screen.findByText("Family Chat")).toBeInTheDocument();
        expect(getStatisticsSnapshotMock).toHaveBeenCalledOnce();
    });

    test("refreshes all cards with one shared request every 60 seconds", async () => {
        vi.useFakeTimers();
        getStatisticsSnapshotMock.mockResolvedValue(snapshot());
        renderWithProviders(<StatsSnapshotCards range="30-days" />);

        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(getStatisticsSnapshotMock).toHaveBeenCalledTimes(1);

        await act(async () => {
            vi.advanceTimersByTime(60_000);
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(getStatisticsSnapshotMock).toHaveBeenCalledTimes(2);
    });

    test("makes only one new request after a range change and never shows the old range values", async () => {
        getStatisticsSnapshotMock
            .mockResolvedValueOnce(snapshot({ messageCount: 30 }))
            .mockResolvedValueOnce(
                snapshot({
                    range: "today",
                    after: 1_786_100_000_000,
                    messageCount: 1,
                    imageCount: 2,
                    videoCount: 3,
                    chatCount: 4,
                    handleCount: 5,
                    attachmentCount: 6,
                    locationCount: 7,
                    topGroup: "Today Group",
                    bestFriend: "Today Friend"
                })
            );
        const rendered = renderWithProviders(<StatsSnapshotCards range="30-days" />);
        expect(await screen.findByText("30")).toBeInTheDocument();

        rendered.rerender(<StatsSnapshotCards range="today" />);
        expect(screen.queryByText("30")).not.toBeInTheDocument();
        expect(await screen.findByText("Today Group")).toBeInTheDocument();
        expect(screen.getByText("Today Friend")).toBeInTheDocument();
        expect(getStatisticsSnapshotMock).toHaveBeenCalledTimes(2);
        expect(getStatisticsSnapshotMock.mock.calls[1]).toEqual(["today"]);
    });

    test("preserves daemon-vetted API guidance instead of retaining stale statistics", async () => {
        getStatisticsSnapshotMock.mockRejectedValue(
            new ApiError("Full Disk Access is required.", 403, "full_disk_access_required")
        );
        renderWithProviders(<StatsSnapshotCards range="365-days" />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not load iMessage statistics: Full Disk Access is required."
        );
        expect(screen.queryByText("1.2k")).not.toBeInTheDocument();
    });

    test.each([
        [new Error("private database path /Users/example/Library/Messages/chat.db"), "/Users/example/Library/Messages/chat.db"],
        ["raw transport failure with private details", "raw transport failure"]
    ])("replaces an arbitrary thrown value with fixed retry guidance", async (thrown, canary) => {
        getStatisticsSnapshotMock.mockRejectedValue(thrown);
        renderWithProviders(<StatsSnapshotCards range="365-days" />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not load iMessage statistics: Check Full Disk Access, then try again."
        );
        expect(alert).not.toHaveTextContent(canary);
        expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    test("shows fixed neutral guidance for an unverifiable shared-contract response", async () => {
        const violation = new AdminContractViolationError("get-statistics-snapshot");
        violation.message = "private database path /Users/example/Library/Messages/chat.db";
        getStatisticsSnapshotMock.mockRejectedValue(violation);
        renderWithProviders(<StatsSnapshotCards range="365-days" />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not load iMessage statistics: The server returned statistics that could not be verified. Try again."
        );
        expect(alert).not.toHaveTextContent("/Users/example/Library/Messages/chat.db");
    });
});
