/**
 * Pure BlueBubbles-tapback ↔ Google-Messages-emoji mapping for the RCS bridge. No I/O, no
 * `react`/DB — unit-tested in isolation.
 *
 * BlueBubbles (iMessage) reactions are "associated messages": a `MessageV1` whose
 * `associatedMessageType` is one of the six classic tapback names — "love"/"like"/"dislike"/
 * "laugh"/"emphasize"/"question" (chat.db codes 2000–2005; see appleConstants `REACTION_TYPES`)
 * — or the SAME name prefixed with "-" for the REMOVED variant (codes 3000–3005). macOS 15+ also
 * has arbitrary-emoji ("emoji"/"-emoji", glyph carried separately) and sticker tapbacks.
 *
 * Google Messages RCS reactions are arbitrary unicode emoji with an add/remove/switch action.
 * This module bridges the two, BOTH directions:
 *   - Outbound (app → RCS): the app's `send-reaction` `reactionType` → a `{ emoji, action }` for
 *     the sidecar's `POST /send-reaction`. Classic tapbacks map through {@link TAPBACK_TO_EMOJI};
 *     an arbitrary-emoji tapback passes its glyph straight through (RCS is emoji-native).
 *   - Inbound (RCS → app): a reacted emoji → the nearest classic `associatedMessageType` string.
 *
 * Inbound arbitrary emoji: an emoji with a near classic match maps to that tapback; any other
 * emoji passes through as an "emoji" tapback with its glyph ({@link inboundRcsReaction}). The
 * app renders those like iMessage emoji tapbacks. {@link emojiToTapback} keeps the older
 * nearest-classic mapping (with the {@link UNKNOWN_EMOJI_FALLBACK}) for callers that need one.
 */
import type { RcsSidecarReaction } from "./rcsTypes";

/** The six classic BlueBubbles tapback base names (chat.db codes 2000–2005). */
export const CLASSIC_TAPBACKS = ["love", "like", "dislike", "laugh", "emphasize", "question"] as const;
export type ClassicTapback = (typeof CLASSIC_TAPBACKS)[number];

/** BlueBubbles classic tapback → the canonical RCS emoji we send for it (outbound). */
export const TAPBACK_TO_EMOJI: Record<ClassicTapback, string> = {
    love: "❤️",
    like: "👍",
    dislike: "👎",
    laugh: "😂",
    emphasize: "‼️",
    question: "❓"
};

/** Inbound: an unrecognized reacted emoji maps to this classic tapback (the app has no raw-emoji UI). */
export const UNKNOWN_EMOJI_FALLBACK: ClassicTapback = "like";

const CLASSIC_SET: ReadonlySet<string> = new Set(CLASSIC_TAPBACKS);
function isClassic(t: string): t is ClassicTapback {
    return CLASSIC_SET.has(t);
}

/**
 * Inbound match table keyed by the NORMALIZED emoji ({@link normalizeEmoji} strips the U+FE0F
 * variation selector + skin-tone modifiers). Covers Google Messages' default reaction set and
 * common near-equivalents; anything not here falls back to {@link UNKNOWN_EMOJI_FALLBACK}.
 */
const EMOJI_TO_TAPBACK: Readonly<Record<string, ClassicTapback>> = {
    // hearts → love
    "❤": "love",
    "🩷": "love",
    "🧡": "love",
    "💛": "love",
    "💚": "love",
    "💙": "love",
    "💜": "love",
    "🖤": "love",
    "🤍": "love",
    "🤎": "love",
    "💗": "love",
    "💖": "love",
    "😍": "love",
    "🥰": "love",
    // thumbs
    "👍": "like",
    "👎": "dislike",
    // laughter
    "😂": "laugh",
    "😆": "laugh",
    "🤣": "laugh",
    "😹": "laugh",
    "😄": "laugh",
    "😃": "laugh",
    // exclamation / surprise → emphasize
    "‼": "emphasize",
    "❗": "emphasize",
    "❕": "emphasize",
    "😮": "emphasize",
    "😯": "emphasize",
    "😲": "emphasize",
    "😳": "emphasize",
    "🔥": "emphasize",
    // question
    "❓": "question",
    "❔": "question",
    "🤔": "question"
};

const VARIATION_SELECTOR_16 = /\uFE0F/g;
const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/gu;

/** Strip the emoji-presentation variation selector + skin-tone modifiers, so heart-with-VS and bare heart match. */
export function normalizeEmoji(emoji: string): string {
    return emoji
        .replace(VARIATION_SELECTOR_16, "")
        .replace(SKIN_TONE, "")
        .replace(/\u200D/g, "")
        .trim();
}

/** Inbound: a reacted emoji → the nearest classic tapback (never null — falls back to `like`). */
export function emojiToTapback(emoji: string): ClassicTapback {
    return EMOJI_TO_TAPBACK[normalizeEmoji(emoji)] ?? UNKNOWN_EMOJI_FALLBACK;
}

/**
 * Inbound: a reacted emoji + whether it's a REMOVAL → the BlueBubbles `associatedMessageType`
 * wire string ("love" for an add, "-love" for a remove). This is the exact field the app parses
 * (`parseReactionType`) to render/clear a tapback badge.
 */
export function emojiToAssociatedType(emoji: string, isRemoval: boolean): string {
    const base = emojiToTapback(emoji);
    return isRemoval ? `-${base}` : base;
}

/** The longest reacted emoji passed through as-is (a ZWJ family sequence is ~11 code points). */
const MAX_PASSTHROUGH_EMOJI_CODE_POINTS = 16;
/** The longest raw glyph accepted for pass-through, in UTF-16 units. */
const MAX_PASSTHROUGH_EMOJI_UTF16 = 64;
/** A pass-through glyph must contain a real emoji character (or a flag's regional indicators). */
const EMOJI_CHARACTER = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/**
 * The six glyphs Gator sends for its classic tapbacks ({@link TAPBACK_TO_EMOJI}), compared after
 * stripping only VS16. Only these come back as classic tapbacks; any other emoji (😍, 🔥, a
 * skin-toned 👍) passes through, so a reaction picked as an emoji returns as that emoji.
 */
const CANONICAL_CLASSIC_GLYPHS: Readonly<Record<string, ClassicTapback>> = Object.fromEntries(
    Object.entries(TAPBACK_TO_EMOJI).map(([tapback, glyph]) => [glyph.replace(VARIATION_SELECTOR_16, ""), tapback])
) as Record<string, ClassicTapback>;

/** One inbound RCS reaction as the app's associated-message fields. */
export interface InboundRcsReaction {
    /** Stable per glyph: the classic name ("love"), or `emoji-<hex code points>` for any other emoji. */
    idKey: string;
    /** "love"/"-love" for a classic glyph; "emoji"/"-emoji" for any other emoji. */
    associatedMessageType: string;
    /** The glyph, present only for an "emoji"/"-emoji" reaction. */
    associatedMessageEmoji?: string;
    /**
     * For a passed-through emoji: the classic tapback older servers relayed it as (its nearest
     * match, or Like). A REMOVAL must also clear that older id, or a badge relayed before this
     * change could never be removed.
     */
    legacyIdKey?: ClassicTapback;
}

/**
 * Inbound: a reacted emoji → the app's reaction fields. One of the six canonical classic glyphs
 * keeps its classic tapback and id. Any other real emoji passes through as an "emoji" tapback with
 * its glyph, which the app renders like an iMessage emoji tapback; its id carries the code points
 * (VS16 and skin tone stripped, so a removal matches its add). A glyph that is empty, oversized, or
 * not an emoji keeps the old nearest-classic mapping.
 */
export function inboundRcsReaction(emoji: string, isRemoval: boolean): InboundRcsReaction {
    const trimmed = emoji.trim();
    const canonical = CANONICAL_CLASSIC_GLYPHS[trimmed.replace(VARIATION_SELECTOR_16, "")];
    const normalized = normalizeEmoji(trimmed);
    const codePoints = [...normalized];
    const passThrough =
        canonical === undefined &&
        trimmed.length <= MAX_PASSTHROUGH_EMOJI_UTF16 &&
        codePoints.length > 0 &&
        codePoints.length <= MAX_PASSTHROUGH_EMOJI_CODE_POINTS &&
        EMOJI_CHARACTER.test(trimmed);
    if (!passThrough) {
        const base = canonical ?? emojiToTapback(trimmed);
        return { idKey: base, associatedMessageType: isRemoval ? `-${base}` : base };
    }
    const hex = codePoints.map(cp => cp.codePointAt(0)!.toString(16)).join("-");
    return {
        idKey: `emoji-${hex}`,
        associatedMessageType: isRemoval ? "-emoji" : "emoji",
        associatedMessageEmoji: trimmed,
        legacyIdKey: emojiToTapback(trimmed)
    };
}

/** The sidecar action + emoji an outbound app `send-reaction` maps to. */
export interface OutboundReaction {
    emoji: string;
    /** The sidecar's `POST /send-reaction` action. We never emit "switch" (the app sends a fresh add). */
    action: "add" | "remove";
}

/**
 * Outbound: the app's `send-reaction` (`reactionType` + optional `reactionEmoji`) → the sidecar
 * `{ emoji, action }`. Returns null when the reaction can't map to an RCS emoji reaction
 * (e.g. a "sticker" tapback), so the caller can reject cleanly.
 *
 *  - classic ("love"/"-love", …) → {@link TAPBACK_TO_EMOJI} + add/remove by the "-" prefix.
 *  - arbitrary-emoji ("emoji"/"-emoji", macOS 15+) → the raw `reactionEmoji` glyph passes through.
 */
export function resolveOutboundReaction(reactionType: string, reactionEmoji?: string): OutboundReaction | null {
    const isRemoval = reactionType.startsWith("-");
    const base = isRemoval ? reactionType.slice(1) : reactionType;
    const action: "add" | "remove" = isRemoval ? "remove" : "add";
    if (/^emoji$/i.test(base)) {
        return reactionEmoji && reactionEmoji.length > 0 ? { emoji: reactionEmoji, action } : null;
    }
    if (!isClassic(base)) return null;
    return { emoji: TAPBACK_TO_EMOJI[base], action };
}

/** The added/removed reactions between two successive snapshots. */
export interface ReactionDiff {
    added: RcsSidecarReaction[];
    removed: RcsSidecarReaction[];
}

/** A reaction's identity for diffing — a snapshot carries at most one (sender, emoji) pair. */
function reactionKey(r: RcsSidecarReaction): string {
    return `${r.sender}${r.emoji}`;
}

/**
 * Diff two reaction snapshots (the sidecar sends full current-state, not deltas). Anything in
 * `next` but not `prev` is an ADD; anything in `prev` but not `next` is a REMOVE. A "switch"
 * (person changes ❤️→👍) surfaces as one remove + one add — exactly what the app's
 * collapse-by-(target, sender, baseType) reducer expects.
 */
export function diffReactions(prev: readonly RcsSidecarReaction[], next: readonly RcsSidecarReaction[]): ReactionDiff {
    const prevKeys = new Set(prev.map(reactionKey));
    const nextKeys = new Set(next.map(reactionKey));
    const added = next.filter(r => !prevKeys.has(reactionKey(r)));
    const removed = prev.filter(r => !nextKeys.has(reactionKey(r)));
    return { added, removed };
}
