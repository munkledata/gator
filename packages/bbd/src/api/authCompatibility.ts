/**
 * Legacy reusable credentials in HTTP/Socket query strings are retained only for deployed-client
 * compatibility. The secure default is off: only an explicit true, supplied by the narrowly parsed
 * `BBD_LEGACY_QUERY_AUTH=1` operator setting, enables the temporary migration bridge.
 */
export const LEGACY_QUERY_AUTH_REMOVAL_DATE = "2027-02-01" as const;

export function legacyQueryAuthEnabled(value: boolean | undefined): boolean {
    return value === true;
}

/** Parse the narrow process setting without silently accepting a typo as a security decision. */
export function parseLegacyQueryAuthSetting(value: string | undefined): boolean | undefined {
    if (value === undefined || value === "") return undefined;
    if (value === "1") return true;
    if (value === "0") return false;
    throw new Error("BBD_LEGACY_QUERY_AUTH must be either 0 or 1");
}
