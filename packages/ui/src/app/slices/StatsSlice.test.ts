import { describe, expect, it } from "vitest";
import StatsReducer, {
    failStatsRequest,
    receiveStatsSnapshot,
    startStatsRequest
} from "./StatsSlice";

const weekSnapshot = {
    range: "7-days" as const,
    after: 123,
    messageCount: 70,
    imageCount: 7,
    videoCount: 2,
    chatCount: 8,
    handleCount: 9,
    attachmentCount: 10,
    locationCount: 11,
    topGroup: "Family",
    bestFriend: "Ada"
};

describe("StatsSlice", () => {
    it("starts a range request by clearing stale cards and errors", () => {
        const previous = {
            requestedRange: "today" as const,
            snapshot: { ...weekSnapshot, range: "today" as const },
            loading: false,
            error: "old failure"
        };

        expect(StatsReducer(previous, startStatsRequest("7-days"))).toEqual({
            requestedRange: "7-days",
            snapshot: null,
            loading: true,
            error: null
        });
    });

    it("stores one complete snapshot for the requested range", () => {
        const loading = StatsReducer(undefined, startStatsRequest("7-days"));
        expect(StatsReducer(loading, receiveStatsSnapshot(weekSnapshot))).toEqual({
            requestedRange: "7-days",
            snapshot: weekSnapshot,
            loading: false,
            error: null
        });
    });

    it("ignores a late snapshot from an older range", () => {
        const loading = StatsReducer(undefined, startStatsRequest("30-days"));
        const next = StatsReducer(loading, receiveStatsSnapshot(weekSnapshot));
        expect(next).toBe(loading);
    });

    it("records only the active range failure", () => {
        const loading = StatsReducer(undefined, startStatsRequest("365-days"));
        const stale = StatsReducer(
            loading,
            failStatsRequest({ range: "7-days", message: "stale error" })
        );
        expect(stale).toBe(loading);

        expect(
            StatsReducer(
                loading,
                failStatsRequest({ range: "365-days", message: "chat.db is unavailable" })
            )
        ).toEqual({
            requestedRange: "365-days",
            snapshot: null,
            loading: false,
            error: "chat.db is unavailable"
        });
    });
});
