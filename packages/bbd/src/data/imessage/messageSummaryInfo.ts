import * as bplist from "bplist-parser";
import { appleDateToUnixMs } from "./appleConstants";
import { attributedBodyText } from "./attributedBody";

const CANONICAL_PART_INDEX = /^(?:0|[1-9][0-9]*)$/;

/**
 * Parse the chat.db `message.message_summary_info` BLOB (macOS 13+) — an edited or unsent
 * ("retracted") message's per-part history — into a small, client-ready wire shape.
 *
 * The BLOB is a binary plist (a flat dict, NOT an NSKeyedArchiver) whose relevant keys are:
 *   - `ec` — "edit compendium": a dict keyed by part index (a numeric STRING) → an ordered
 *     array of revision dicts, [0] = original text … [last] = current text. Each revision has
 *     `t` (typedstream-encoded attributedBody bytes for that revision — decoded here via the
 *     shared {@link attributedBodyText}) and `d` (the edit timestamp). An optional `bcg` GUID
 *     is deliberately ignored.
 *   - `rp` — an array of retracted (unsent) part indexes (ints).
 * The BLOB's other keys (`otr` part ranges, `amc`, `ust`, …) are intentionally not surfaced —
 * the exporter treats them as opaque and we do not invent semantics for them.
 *
 * The `d` timestamp is Cocoa/Apple SECONDS since 2001-01-01 (NOT nanoseconds), so it goes
 * through {@link appleDateToUnixMs} in explicit "seconds" mode. Verified empirically against
 * this repo's real chat.db: the last revision's `d` lands on the row's `date_edited` and the
 * first revision's `d` on the original `date`, to the millisecond, across 500+ edited rows.
 *
 * Total, never throws (invariant 5): any non-Buffer / non-bplist / malformed / structurally
 * empty input returns `null`. Returns `null` — not `{}` — when the BLOB parses but carries
 * neither edit history nor retracted parts, so a caller emits the key only when there is real
 * data (presence-driven wire, invariant 1). Each inner key is omitted when its source is
 * absent or empty.
 */
export interface MessageSummaryInfo {
    /** Part index → ordered revisions ([0] = original … [last] = current). Omitted when no `ec`. */
    editedParts?: Record<number, { date: number | null; text: string | null }[]>;
    /** Indexes of parts the sender unsent (`rp`). Omitted when none. */
    retractedParts?: number[];
}

export function parseMessageSummaryInfo(blob: unknown): MessageSummaryInfo | null {
    if (!Buffer.isBuffer(blob) || blob.length < 8) return null;
    if (blob.toString("utf8", 0, 6) !== "bplist") return null;
    try {
        const res = bplist.parseBuffer<unknown>(blob);
        const root = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
        if (!root || typeof root !== "object") return null;

        const out: MessageSummaryInfo = {};

        const ec = root["ec"];
        if (ec && typeof ec === "object" && !Array.isArray(ec)) {
            const editedParts: Record<number, { date: number | null; text: string | null }[]> = {};
            for (const [key, value] of Object.entries(ec as Record<string, unknown>)) {
                if (!CANONICAL_PART_INDEX.test(key)) continue;
                const partIndex = Number(key);
                if (!Number.isSafeInteger(partIndex)) continue;
                if (!Array.isArray(value) || value.length === 0) continue;
                editedParts[partIndex] = value.map(rev => {
                    const r = (rev ?? {}) as Record<string, unknown>;
                    // `d` is Cocoa SECONDS since 2001 — scale explicitly, never via the auto heuristic.
                    const date = typeof r["d"] === "number" ? appleDateToUnixMs(r["d"], "seconds") : null;
                    return { date, text: attributedBodyText(r["t"]) };
                });
            }
            if (Object.keys(editedParts).length > 0) out.editedParts = editedParts;
        }

        const rp = root["rp"];
        if (Array.isArray(rp)) {
            const retractedParts = rp.filter(
                (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
            );
            if (retractedParts.length > 0) out.retractedParts = retractedParts;
        }

        // Parsed fine but nothing to report → treat as absent (null), not an empty object.
        if (out.editedParts === undefined && out.retractedParts === undefined) return null;
        return out;
    } catch {
        return null;
    }
}
