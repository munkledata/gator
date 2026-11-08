/** Format an ISO expiry as a friendly date + an "in N days" / "N days ago" hint (HTTPS settings and Home). */
export function expiryLabel(iso: string | null): { text: string; known: boolean; soon: boolean; expired: boolean } {
    if (!iso) return { text: 'unknown', known: false, soon: false, expired: false };
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return { text: 'unknown', known: false, soon: false, expired: false };
    const remainingMs = d.getTime() - Date.now();
    const expired = remainingMs < 0;
    const days = Math[expired ? 'floor' : 'ceil'](Math.abs(remainingMs) / 86_400_000);
    return {
        text: `${d.toLocaleDateString()} ${d.toLocaleTimeString()} (${expired ? `${days} days ago` : `in ${days} days`})`,
        known: true,
        soon: !expired && remainingMs <= 1_209_600_000,
        expired
    };
}
