/**
 * Timer policy shared by persisted configuration and the runtime scheduler.
 *
 * Node clamps delays above a signed 32-bit millisecond value to a near-immediate timer. Keep the
 * configured seconds inside that boundary so a corrupted/legacy value cannot turn DDNS into a
 * request loop.
 */
export const CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS = 300;
export const CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS = 60;
export const CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS = Math.floor(2_147_483_647 / 1000);

/** Defensive runtime normalization for settings that did not pass through ConfigSchema. */
export function normalizeCloudflareDdnsIntervalSeconds(value: number): number {
    if (!Number.isFinite(value)) return CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS;
    return Math.min(
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
        Math.max(CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS, Math.trunc(value))
    );
}
