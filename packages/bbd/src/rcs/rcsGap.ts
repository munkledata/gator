import type { RcsSyncState } from "./RcsCacheStore";
import type { RcsSidecarConversation } from "./rcsTypes";

/**
 * The forward-reconcile decision logic — PURE. No I/O, no clock, no database.
 *
 * Everything in this module answers one of two questions: "does this conversation need a
 * sweep?" and "may this page advance the watermark?". Both are the kind of subtle predicate
 * that is impossible to reason about from a service class full of awaits, so they live here
 * where a test can drive every branch in microseconds.
 *
 * The bug this whole layer exists to prevent was not a missing retry. It was
 * `setCursor(convId, null, true)` letting a statement about the PAST ("we finished walking
 * backward") become a permanent decision about the FUTURE ("never look at this conversation
 * again"). So the rule enforced throughout this file: **nothing here may ever return a
 * permanently-terminal answer.** Backoff yes; give-up never.
 */

/** How long a conversation may go without a watermark-ignoring re-walk. */
export const DEEP_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

/** Attempts before a conversation is parked in `cooldown` — which is still NOT terminal. */
export const COOLDOWN_AFTER_ATTEMPTS = 8;

/** How long `cooldown` parks a conversation before it becomes eligible again. */
export const COOLDOWN_MS = 6 * 60 * 60_000;

/** Max conversations swept per tick, so a burst is spread over minutes. */
export const MAX_SWEEPS_PER_TICK = 3;

/** Page size and caps for one conversation's sweep. */
export const SWEEP_PAGE_SIZE = 50;
export const SWEEP_MAX_PAGES = 6;
export const SWEEP_MAX_MESSAGES = 300;

/**
 * Google message ids are decimal strings in practice (prod: all 4,475 numeric, 17..16000) but
 * the wire type is a string and nothing guarantees it. Returns 0 for anything that is not a
 * clean non-negative integer, so a caller compares a real number or nothing at all — never
 * `NaN`, which silently makes every comparison false.
 */
export function numericId(id: string | null | undefined): number {
    if (typeof id !== "string" || !/^\d+$/.test(id)) return 0;
    const n = Number(id);
    return Number.isSafeInteger(n) ? n : 0;
}

/**
 * Ordering over the six status labels the sidecar emits, so a sweep can never move a message
 * BACKWARD.
 *
 * Why this is needed: a sweep re-reads history, and the phone may report an older view of a
 * message than the live stream already gave us — a page saying `sent` for a message we already
 * know was `read`. Without a rank, the sweep's upsert would regress the bubble and the user
 * would watch read receipts disappear during a recovery.
 *
 * `failed` deliberately outranks the delivery ladder: a failure is terminal information about
 * an outgoing message and must not be overwritten by a stale `sending` frame.
 */
export function statusRank(status: string): number {
    switch (status) {
        case "sending":
            return 1;
        case "sent":
            return 2;
        case "received":
            return 3;
        case "delivered":
            return 4;
        case "read":
            return 5;
        case "failed":
            return 6;
        default:
            return 0;
    }
}

/** Why a sweep was scheduled — logged, so the degraded branches are visible rather than silent. */
export type SweepReason = "never-swept" | "continuation" | "id-ahead" | "timestamp-ahead" | "deep-sweep";

export interface SweepDecision {
    sweep: boolean;
    reason?: SweepReason;
    /** True when the watermark must be IGNORED for this sweep (the daily backstop). */
    deep: boolean;
    /** How far the phone appears to be ahead of us; used only for ordering. */
    behind: number;
}

/**
 * Decide whether one conversation needs a sweep.
 *
 * THE MISSING-ROW TRAP: `state` is `undefined` for a conversation that has never stored a
 * message, because the Phase-2 seed derives watermarks from `rcs_messages GROUP BY conv_id`.
 * On prod that is conversations 39 and 208 — the exact two this design exists to recover. A
 * predicate written as `state.hwMsgId === 0` reads `undefined`, throws or skips, and they stay
 * empty forever. Hence `!state ||` first, before anything else.
 *
 * Finish pending walks and forward gaps before the bounded maintenance backstop. The backstop
 * still runs when every currency test says clean. Interior holes —
 * which prod demonstrably has, ids 15858/15933/15934/15984 missing while newer ids in the same
 * range arrived fine — are invisible to a watermark comparison by construction.
 */
export function needsSweep(
    conv: Pick<RcsSidecarConversation, "latestMessageID" | "lastMessageTimestampMs">,
    state: RcsSyncState | undefined,
    now: number
): SweepDecision {
    // Backoff applies to every reason INCLUDING the deep sweep: a conversation that is failing
    // must not be hammered just because a day has passed.
    if (state && now < state.nextAttemptAt) return { sweep: false, deep: false, behind: 0 };

    // Never swept. Missing row and hwMsgId 0 are the SAME condition — see the doc above.
    if (!state || state.hwMsgId === 0) {
        return { sweep: true, reason: "never-swept", deep: true, behind: Number.MAX_SAFE_INTEGER };
    }

    if (state.gapCursor) {
        // An unfinished walk resumes from its saved cursor and may stop as soon as it reads back to
        // the saved watermark. That is safe for rows this build writes: only a sweep that read the
        // messages raises hw_msg_id, and while gap_cursor is set this conversation only gets this
        // continuation, so the watermark is still the one from before the walk began. Older builds
        // also raised it on live messages; RcsCacheStore sets the rows they left mid-walk back to
        // hw 0 once, so those walk to the end as never-swept (above).
        return { sweep: true, reason: "continuation", deep: false, behind: Number.MAX_SAFE_INTEGER };
    }

    const latest = numericId(conv.latestMessageID);
    if (latest > state.hwMsgId) {
        return { sweep: true, reason: "id-ahead", deep: false, behind: latest - state.hwMsgId };
    }

    // DEGRADED FALLBACK — only when the phone sent no id at all. The timestamp is a far weaker
    // signal (prod: id and time order agree on just 912 of 4,495 adjacent pairs), so a caller
    // that sees this reason should log it: a bridge permanently in this branch is not delivering
    // `latestMessageID` and the gap gate is weaker than designed.
    const ts = conv.lastMessageTimestampMs ?? 0;
    if (latest === 0 && ts > state.hwTsMs) {
        return { sweep: true, reason: "timestamp-ahead", deep: false, behind: 1 };
    }
    if (now - state.deepSweptAt > DEEP_SWEEP_INTERVAL_MS) {
        return { sweep: true, reason: "deep-sweep", deep: true, behind: 0 };
    }
    return { sweep: false, deep: false, behind: 0 };
}

/**
 * Exponential backoff with a ceiling. Never returns Infinity and never signals "stop" — the
 * caller parks at {@link COOLDOWN_MS} after {@link COOLDOWN_AFTER_ATTEMPTS} and then retries
 * anyway. There is deliberately no attempt count at which a conversation is abandoned.
 */
export function backoffMs(attempts: number): number {
    if (attempts <= 0) return 0;
    if (attempts >= COOLDOWN_AFTER_ATTEMPTS) return COOLDOWN_MS;
    // 30s, 60s, 2m, 4m, 8m, 16m, 32m
    return Math.min(30_000 * 2 ** (attempts - 1), 32 * 60_000);
}

/**
 * May this page end the sweep?
 *
 * The stop condition is "we inserted nothing new AND everything on this page is at or below the
 * watermark" — i.e. we have demonstrably read back into ground we already hold, so the run from
 * the newest message down to the old watermark is contiguous and the watermark may advance.
 *
 * BOTH halves are required. Inserting nothing is not enough on its own: a page of messages we
 * already have but which sit ABOVE the watermark means the watermark is simply stale and the
 * walk must continue. And every-id-below is not enough on its own either, because a page can
 * contain ids below the watermark that we nonetheless had never stored.
 *
 * Returns false for an EMPTY page, deliberately: an empty page proves nothing about contiguity,
 * and the caller treats "no next cursor" as the separate, legitimate end-of-history condition.
 */
export function pageMeetsWatermark(
    page: readonly { messageID: string }[],
    hwMsgId: number,
    insertedThisPage: number
): boolean {
    if (page.length === 0) return false;
    if (insertedThisPage > 0) return false;
    return page.every(m => {
        const n = numericId(m.messageID);
        // A non-numeric id cannot be shown to be below the watermark, so it must not be treated
        // as evidence of contiguity — err toward sweeping again rather than toward stopping.
        return n > 0 && n <= hwMsgId;
    });
}

/**
 * Order the sweep queue: never-swept conversations first (they hold the most missing data),
 * then by how far behind the watermark is. Stable and total, so a tick's selection is
 * deterministic and testable.
 */
export function orderSweepQueue<T extends { decision: SweepDecision }>(items: readonly T[]): T[] {
    return [...items].sort((a, b) => {
        const aNever = a.decision.reason === "never-swept" ? 1 : 0;
        const bNever = b.decision.reason === "never-swept" ? 1 : 0;
        if (aNever !== bNever) return bNever - aNever;
        return b.decision.behind - a.decision.behind;
    });
}
