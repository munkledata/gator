/** Exact one-request protocol spoken over the owner-only local RCS refresh socket. */
export const RCS_REFRESH_TRIGGER_REQUEST = "RCS-REFRESH/1\n";

/** Outcomes produced by the server-owned Firefox refresh action. */
export const RCS_REFRESH_ACTION_RESULTS = [
    "applied",
    "staged",
    "disabled",
    "unpaired",
    "missing-cookies",
    "unavailable"
] as const;

export type RcsRefreshActionResult = (typeof RCS_REFRESH_ACTION_RESULTS)[number];

/** Transport-only outcomes. They never grant a different operation or expose error prose. */
export const RCS_REFRESH_TRANSPORT_RESULTS = ["busy", "invalid-request", "shutting-down"] as const;
export type RcsRefreshTransportResult = (typeof RCS_REFRESH_TRANSPORT_RESULTS)[number];
export type RcsRefreshResult = RcsRefreshActionResult | RcsRefreshTransportResult;

export interface RcsRefreshOutcome {
    result: RcsRefreshActionResult;
    stale: boolean;
}

export interface RcsRefreshWireResponse {
    version: 1;
    result: RcsRefreshResult;
    stale: boolean;
}

const ACTION_RESULT_SET = new Set<string>(RCS_REFRESH_ACTION_RESULTS);

export function isRcsRefreshOutcome(value: unknown): value is RcsRefreshOutcome {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const candidate = value as Partial<RcsRefreshOutcome>;
    return (
        typeof candidate.result === "string" &&
        ACTION_RESULT_SET.has(candidate.result) &&
        typeof candidate.stale === "boolean"
    );
}
