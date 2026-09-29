/**
 * The supported dashboard windows. These are deliberately named calendar ranges: the daemon
 * resolves them against its local timezone and returns the exact Unix-ms cutoff in the snapshot.
 */
export const STATS_RANGES = ["all-time", "today", "7-days", "30-days", "180-days", "365-days"] as const;

export type StatsRangeV1 = (typeof STATS_RANGES)[number];

/**
 * One internally consistent read of the iMessage dashboard statistics.
 *
 * `after` is the inclusive Unix-ms lower bound used by every field. It is null only for the
 * all-time range. Returning it makes the server's local-calendar interpretation explicit to
 * clients instead of asking each card to calculate its own rolling timestamp.
 */
export interface StatsSnapshotV1 {
    range: StatsRangeV1;
    after: number | null;
    messageCount: number;
    chatCount: number;
    handleCount: number;
    attachmentCount: number;
    imageCount: number;
    videoCount: number;
    locationCount: number;
    topGroup: string;
    bestFriend: string;
}
