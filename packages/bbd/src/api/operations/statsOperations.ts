import type { StatsRangeV1, StatsSnapshotV1 } from "@bluebubbles/protocol";
import {
    AdminDashboardOperations,
    STATISTICS_SNAPSHOT_FIXTURE
} from "@bluebubbles/admin-contract";
import type { StatsReader } from "../../data/imessage/StatsReader";
import { defineContractOperation, type Operation } from "../Operation";

const CALENDAR_DAY_COUNTS: Record<Exclude<StatsRangeV1, "all-time">, number> = {
    today: 1,
    "7-days": 7,
    "30-days": 30,
    "180-days": 180,
    "365-days": 365
};

/**
 * Resolve a named range to local midnight. Subtracting calendar dates (rather than a fixed number
 * of milliseconds) keeps the boundary at midnight across daylight-saving transitions.
 */
export function statsRangeStartUnixMs(range: StatsRangeV1, now: Date): number | null {
    if (range === "all-time") return null;
    const dayCount = CALENDAR_DAY_COUNTS[range];
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (dayCount - 1)).getTime();
}

export interface StatsOperationDeps {
    stats: Pick<StatsReader, "snapshot">;
    /** Injectable wall clock for deterministic local-calendar boundary tests. */
    now?: () => Date;
}

/** One authenticated operation replaces the dashboard's independently timed compatibility calls. */
export function buildStatsOperations(deps: StatsOperationDeps): Operation[] {
    const { inputSchema, ...contract } = AdminDashboardOperations.getStatisticsSnapshot;
    return [
        defineContractOperation({
            ...contract,
            auth: true,
            input: inputSchema,
            summary: "Read one internally consistent iMessage statistics snapshot",
            examples: [
                {
                    name: "thirty-day-snapshot",
                    input: { range: "30-days" },
                    output: STATISTICS_SNAPSHOT_FIXTURE
                }
            ],
            handler: (_ctx, input): StatsSnapshotV1 => {
                const range = input.range;
                const after = statsRangeStartUnixMs(range, deps.now?.() ?? new Date());
                const snapshot = deps.stats.snapshot(after);
                return {
                    range,
                    after,
                    messageCount: snapshot.messageCount,
                    chatCount: snapshot.chatCount,
                    handleCount: snapshot.handleCount,
                    attachmentCount: snapshot.attachmentCount,
                    imageCount: snapshot.imageCount,
                    videoCount: snapshot.videoCount,
                    locationCount: snapshot.locationCount,
                    topGroup: snapshot.topGroup,
                    bestFriend: snapshot.bestFriend
                };
            }
        })
    ];
}
