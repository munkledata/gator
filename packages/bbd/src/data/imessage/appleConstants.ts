/**
 * The one place every Apple chat.db magic number lives.
 *
 * The legacy server scatters these constants (reaction codes, item types, the
 * Cocoa epoch, chat styles) across transformers and inline checks. Centralizing
 * them — and committing fixtures that pin them against the per-OS sample schemas —
 * is what lets the rest of the read path stay declarative.
 */

/** 2001-01-01T00:00:00Z in Unix milliseconds. A compile-time UTC constant — the
 *  legacy code derived this from a parsed locale string, which is locale-fragile. */
export const COCOA_EPOCH_UNIX_MS = 978_307_200_000;

/**
 * Convert an Apple chat.db date to Unix milliseconds.
 *
 * Dates are nanoseconds-since-2001 on macOS 10.13+ (every currently-supported
 * release) and seconds-since-2001 on 10.12 and earlier. `auto` distinguishes them
 * by magnitude: a nanosecond value for any plausible date dwarfs 1e11, a second
 * value is far below it. Returns null for the 0/absent sentinel.
 */
export function appleDateToUnixMs(
    value: number | null | undefined,
    mode: "auto" | "nanoseconds" | "seconds" = "auto"
): number | null {
    if (value == null || value === 0) return null;
    const useNanos = mode === "nanoseconds" || (mode === "auto" && Math.abs(value) > 1e11);
    return useNanos ? value / 1e6 + COCOA_EPOCH_UNIX_MS : value * 1000 + COCOA_EPOCH_UNIX_MS;
}

/** Inverse of {@link appleDateToUnixMs} (always emits nanoseconds, for modern macOS). */
export function unixMsToAppleNanos(unixMs: number): number {
    return Math.round((unixMs - COCOA_EPOCH_UNIX_MS) * 1e6);
}

/** associated_message_type → reaction name. 2000–2005 add, 3000–3005 remove;
 *  2006/3006 arbitrary-emoji tapback (glyph in `associated_message_emoji`),
 *  2007/3007 sticker tapback. Emoji + sticker tapbacks are macOS 15 (Sequoia) /
 *  iOS 18+ and carry unchanged into macOS 26 (Tahoe). The 2006↔emoji / 2007↔sticker
 *  assignment is verified against Apple's chat.db (imessage-exporter `get_tapback`);
 *  it was previously transposed here. */
export const REACTION_TYPES: Readonly<Record<number, string>> = {
    2000: "love",
    2001: "like",
    2002: "dislike",
    2003: "laugh",
    2004: "emphasize",
    2005: "question",
    2006: "emoji",
    2007: "sticker",
    3000: "-love",
    3001: "-like",
    3002: "-dislike",
    3003: "-laugh",
    3004: "-emphasize",
    3005: "-question",
    3006: "-emoji",
    3007: "-sticker"
};

/** True for the emoji-tapback add/remove codes, whose glyph lives in `associated_message_emoji`. */
export function isEmojiReaction(associatedMessageType: number | null | undefined): boolean {
    return associatedMessageType === 2006 || associatedMessageType === 3006;
}

export function isReaction(associatedMessageType: number | null | undefined): boolean {
    return associatedMessageType != null && associatedMessageType >= 2000 && associatedMessageType <= 3007;
}

/**
 * message.item_type — what KIND of row this is. 0 is a normal text message; every other
 * value is a system / group "transcript" item (a client should render it as a status line,
 * never a blank bubble). The discriminator for the group families lives in a sibling column:
 * item_type 1 → group_action_type via {@link GROUP_ACTION_TYPE}; item_type 3 →
 * group_action_type via {@link GROUP_EVENT_ACTION}; item_type 4 → `share_status` (see note).
 *
 * Confidence per value — verified against imessage-exporter `develop` (Variant / GroupAction
 * enums) + Apple's decompiled IMDPersistence / IMDaemonCore frameworks, with live-DB rows on
 * the dev Mac cross-checked strictly read-only:
 *   0 MESSAGE            normal text message.                                          [HIGH]
 *   1 PARTICIPANT_CHANGE someone was added/removed (group_action_type 0=add, 1=remove),
 *                        or a self phone-number change (when handle_id == other_handle). [HIGH]
 *   2 GROUP_NAME_CHANGE  group display name changed (for any group_action_type).        [HIGH]
 *   3 GROUP_EVENT        a group-event FAMILY (icon / left / background), discriminated by
 *                        group_action_type — see {@link GROUP_EVENT_ACTION}.            [HIGH]
 *   4 SHARED_LOCATION    legacy location-share start/stop. group_action_type=0; start vs stop
 *                        comes from `share_status` (false → started, true → stopped), NOT
 *                        `share_direction` (whose meaning is unconfirmed).              [HIGH]
 *   5 KEPT_AUDIO_MESSAGE recipient tapped "Keep" on an expiring audio message.          [HIGH]
 *   6 SHAREPLAY          a SharePlay session item.                                      [HIGH]
 *
 * NOTE: `share_status` / `share_direction` are intentionally NOT in WANTED_MESSAGE_COLUMNS —
 * the wire doesn't emit shared-location start/stop yet, and invariant #2 forbids selecting a
 * column we don't consume. Add both together if/when the serializer starts emitting them.
 */
export const ITEM_TYPE = {
    MESSAGE: 0,
    PARTICIPANT_CHANGE: 1,
    GROUP_NAME_CHANGE: 2,
    /** Renamed from GROUP_ICON_CHANGE (schema-gaps P5): item_type=3 is a group-event FAMILY
     *  (icon set/removed, participant left, background changed/removed) discriminated by
     *  group_action_type — not specifically an icon change. See {@link GROUP_EVENT_ACTION}. */
    GROUP_EVENT: 3,
    SHARED_LOCATION: 4,
    KEPT_AUDIO_MESSAGE: 5,
    SHAREPLAY: 6
} as const;

/**
 * message.group_action_type WHEN item_type === PARTICIPANT_CHANGE (1): whether a participant
 * was added to or removed from the group. The SAME physical column carries a DIFFERENT set of
 * meanings under item_type=3 — see {@link GROUP_EVENT_ACTION}.
 */
export const GROUP_ACTION_TYPE = {
    ADD: 0,
    REMOVE: 1
} as const;

/**
 * message.group_action_type WHEN item_type === GROUP_EVENT (3): which group event occurred.
 * Source: imessage-exporter GroupAction enum + Apple IMDPersistence (the chat.db trimmer that
 * preserves current group-icon state) + this repo's transcriptBackground.ts (group_action_type=4).
 *
 * Confidence per value:
 *   0 PARTICIPANT_LEFT    a member left the group (distinct from being removed = item_type 1). [HIGH]
 *   1 ICON_SET            group photo/icon set or changed.                                     [HIGH]
 *   2 ICON_REMOVED        group photo/icon cleared.                                            [HIGH]
 *   4 BACKGROUND_CHANGED  chat transcript background/wallpaper changed (see transcriptBackground.ts). [HIGH]
 *   6 BACKGROUND_REMOVED  chat transcript background cleared.                                  [HIGH]
 *
 * DELIBERATELY UNNAMED — observed on the dev Mac but semantics genuinely unconfirmed, and a
 * wrong constant name is worse than none, so these stay as documentation only:
 *   3  observed, semantics unconfirmed (likely an icon-change VARIANT: Apple's DB trimmer
 *      preserves group_action_type IN (1,3) as current-icon state, and dremin/message-bridge
 *      renders 1 and 3 identically as "Changed the group photo" — circumstantial, NOT verified).
 *   5  observed elsewhere, unconfirmed — left unmapped.
 */
export const GROUP_EVENT_ACTION = {
    PARTICIPANT_LEFT: 0,
    ICON_SET: 1,
    ICON_REMOVED: 2,
    BACKGROUND_CHANGED: 4,
    BACKGROUND_REMOVED: 6
} as const;

/** chat.style. */
export const CHAT_STYLE = {
    GROUP: 43,
    DIRECT: 45
} as const;

/**
 * Apple "Send Later" (scheduled message) columns — message.schedule_type / schedule_state.
 *
 * Feature ships in macOS 15 (Sequoia) / iOS 18+ (the columns themselves appear on macOS 14, which
 * is only the column-presence floor). ColumnSet.project drops both columns on older macOS, so the
 * predicate below simply reads `undefined` and returns false there.
 *
 * Source (VERIFIED against Apple's own decompiled IMDPersistence framework): IMDDatabase.m's
 * pending-list query `fetchScheduledMessageRecordsForChatRecordWithGUID` selects
 *   schedule_type == 2 AND schedule_state IN (1, 2) ORDER BY date ASC
 * so:
 *   - schedule_type 2  = "scheduled (Send Later)"; 0 = ordinary.
 *   - schedule_state 1 AND 2 are BOTH pending/upcoming states.
 *   - while pending, `date` holds the FUTURE scheduled send time.
 *
 * Live validation on this Mac (2026-09-01) observed two on-time sends with the same transition:
 *   - pending: schedule_type=2, schedule_state=2, is_sent=1
 *   - sent:    schedule_type=2, schedule_state=3, is_sent=1
 *   - `date` stayed at the scheduled send time and delivery/read dates were initially absent.
 * Therefore raw `is_sent` is NOT a pending/sent discriminator. Cancellation state and the
 * early-"Send Now" date behavior remain unconfirmed; neither is needed by the pending predicate.
 */
export const SCHEDULE_TYPE = {
    NONE: 0,
    SCHEDULED: 2
} as const;

/** schedule_state values that mean "pending / upcoming" (per Apple's own pending-list query). */
export const SCHEDULE_STATE_PENDING: readonly number[] = [1, 2];

/** schedule_state observed after two successful, on-time Send-Later deliveries on this Mac. */
export const SCHEDULE_STATE = {
    SENT: 3
} as const;

/**
 * True for an Apple Send-Later message that is still PENDING (scheduled but not yet sent) — the
 * live listener suppresses these so a message that hasn't sent can't surface/notify. A pending row
 * is INSERTed at scheduling time with a FUTURE `date`; emitting it as new-message would show a
 * message from the future.
 *
 * Pending definition (Apple's pending-list query, confirmed by live observation):
 *   schedule_type === 2  AND  schedule_state ∈ {1, 2}.
 *
 * Do not inspect `is_sent`: Apple already stores 1 there while the scheduled message is pending.
 * Suppression ends when schedule_state leaves the pending set (observed on-time send: 2 → 3).
 * Returns false when the schedule columns are absent/undefined (older macOS) or non-numeric — those
 * rows are untouched and behave exactly as before.
 */
export function isPendingScheduled(row: Record<string, unknown>): boolean {
    if (row["schedule_type"] !== SCHEDULE_TYPE.SCHEDULED) return false;
    const state = row["schedule_state"];
    return typeof state === "number" && SCHEDULE_STATE_PENDING.includes(state);
}
