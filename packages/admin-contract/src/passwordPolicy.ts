/**
 * The shared server password is currently a single authentication factor. Existing installations
 * may retain an older shorter value, but every new write must meet this current minimum.
 *
 * Count Unicode code points rather than UTF-16 code units so browser and daemon admission agree for
 * non-ASCII passwords. Do not add character-class composition rules here; length and secrecy are
 * the useful controls while scoped per-device credentials replace routine password use.
 */
export const SERVER_PASSWORD_MIN_CODE_POINTS = 15 as const;

export const SERVER_PASSWORD_MINIMUM_MESSAGE =
    "The server password must contain at least 15 characters." as const;

export const SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE =
    "The server password cannot use the reserved paired-device credential format." as const;

export function serverPasswordMeetsMinimum(value: unknown): value is string {
    if (typeof value !== "string") return false;
    let codePoints = 0;
    for (const _character of value) {
        codePoints += 1;
        if (codePoints >= SERVER_PASSWORD_MIN_CODE_POINTS) return true;
    }
    return false;
}
