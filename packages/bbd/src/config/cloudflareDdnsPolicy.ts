import {
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
} from "@bluebubbles/admin-contract";

/**
 * Timer policy shared by persisted configuration and the runtime scheduler.
 *
 * The interval's range is defined once in @bluebubbles/admin-contract (configFields.ts) and shared
 * with the config contract and its browser guard. Its maximum keeps the timer inside Node's signed
 * 32-bit millisecond limit.
 */
export { CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS, CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS };
export const CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS = 300;

/** Defensive runtime normalization for settings that did not pass through ConfigSchema. */
export function normalizeCloudflareDdnsIntervalSeconds(value: number): number {
    if (!Number.isFinite(value)) return CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS;
    return Math.min(
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
        Math.max(CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS, Math.trunc(value))
    );
}
