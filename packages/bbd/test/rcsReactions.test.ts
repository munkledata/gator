import { test } from "node:test";
import assert from "node:assert/strict";
import {
    TAPBACK_TO_EMOJI,
    UNKNOWN_EMOJI_FALLBACK,
    emojiToTapback,
    emojiToAssociatedType,
    inboundRcsReaction,
    resolveOutboundReaction,
    diffReactions,
    normalizeEmoji
} from "../src/rcs/rcsReactions";

test("outbound: every classic tapback maps to its canonical emoji with action=add", () => {
    assert.deepEqual(resolveOutboundReaction("love"), { emoji: "❤️", action: "add" });
    assert.deepEqual(resolveOutboundReaction("like"), { emoji: "👍", action: "add" });
    assert.deepEqual(resolveOutboundReaction("dislike"), { emoji: "👎", action: "add" });
    assert.deepEqual(resolveOutboundReaction("laugh"), { emoji: "😂", action: "add" });
    assert.deepEqual(resolveOutboundReaction("emphasize"), { emoji: "‼️", action: "add" });
    assert.deepEqual(resolveOutboundReaction("question"), { emoji: "❓", action: "add" });
});

test("outbound: a '-' prefixed tapback maps to action=remove with the SAME emoji", () => {
    assert.deepEqual(resolveOutboundReaction("-love"), { emoji: "❤️", action: "remove" });
    assert.deepEqual(resolveOutboundReaction("-question"), { emoji: "❓", action: "remove" });
});

test("outbound: an arbitrary-emoji tapback passes the glyph straight through (RCS is emoji-native)", () => {
    assert.deepEqual(resolveOutboundReaction("emoji", "🎉"), { emoji: "🎉", action: "add" });
    assert.deepEqual(resolveOutboundReaction("-emoji", "🎉"), { emoji: "🎉", action: "remove" });
    // An emoji tapback with no glyph can't map.
    assert.equal(resolveOutboundReaction("emoji"), null);
});

test("outbound: a non-mappable tapback (sticker) returns null so the op rejects cleanly", () => {
    assert.equal(resolveOutboundReaction("sticker"), null);
    assert.equal(resolveOutboundReaction("-sticker"), null);
});

test("inbound: each canonical emoji round-trips back to its tapback base", () => {
    for (const [base, emoji] of Object.entries(TAPBACK_TO_EMOJI)) {
        assert.equal(emojiToTapback(emoji), base, `${emoji} → ${base}`);
    }
});

test("inbound: variation selectors + skin tones are normalized before matching", () => {
    assert.equal(normalizeEmoji("❤️"), "❤"); // strips U+FE0F
    assert.equal(emojiToTapback("❤"), "love"); // bare heart, no VS16
    assert.equal(emojiToTapback("👍🏽"), "like"); // skin-tone thumbs
});

test("inbound: near-equivalent emoji map to a sensible tapback; unknown falls back", () => {
    assert.equal(emojiToTapback("😆"), "laugh");
    assert.equal(emojiToTapback("🤣"), "laugh");
    assert.equal(emojiToTapback("😮"), "emphasize");
    assert.equal(emojiToTapback("🩷"), "love");
    // An emoji with no near match → the documented fallback, never dropped.
    assert.equal(emojiToTapback("🦄"), UNKNOWN_EMOJI_FALLBACK);
});

test("inbound: emojiToAssociatedType produces the app's wire strings incl. the removal variant", () => {
    assert.equal(emojiToAssociatedType("❤️", false), "love");
    assert.equal(emojiToAssociatedType("❤️", true), "-love");
    assert.equal(emojiToAssociatedType("😂", true), "-laugh");
});

test("diff: added + removed computed from two successive full snapshots (incl. a switch)", () => {
    const prev = [
        { sender: "+1555", emoji: "❤️" },
        { sender: "+1666", emoji: "👍" }
    ];
    const next = [
        { sender: "+1666", emoji: "👍" }, // unchanged
        { sender: "+1555", emoji: "😂" } // +1555 switched ❤️ → 😂
    ];
    const { added, removed } = diffReactions(prev, next);
    assert.deepEqual(added, [{ sender: "+1555", emoji: "😂" }]);
    assert.deepEqual(removed, [{ sender: "+1555", emoji: "❤️" }]);
});

test("diff: first sight (empty prev) treats all reactions as added; empty next removes all", () => {
    const snap = [{ sender: "+1555", emoji: "❤️" }];
    assert.deepEqual(diffReactions([], snap), { added: snap, removed: [] });
    assert.deepEqual(diffReactions(snap, []), { added: [], removed: snap });
});

test("inboundRcsReaction: only the six canonical glyphs stay classic; other emoji pass through", () => {
    assert.deepEqual(inboundRcsReaction("❤️", false), { idKey: "love", associatedMessageType: "love" });
    assert.deepEqual(inboundRcsReaction("👍", true), { idKey: "like", associatedMessageType: "-like" });
    // A near match (😍) or a skin-toned thumb now comes back as that emoji, with the classic id older
    // servers used kept as legacyIdKey for removals.
    assert.deepEqual(inboundRcsReaction("😍", false), {
        idKey: "emoji-1f60d",
        associatedMessageType: "emoji",
        associatedMessageEmoji: "😍",
        legacyIdKey: "love"
    });
    assert.deepEqual(inboundRcsReaction("👍🏽", true), {
        idKey: "emoji-1f44d",
        associatedMessageType: "-emoji",
        associatedMessageEmoji: "👍🏽",
        legacyIdKey: "like"
    });
    assert.equal(inboundRcsReaction("🦄", false).legacyIdKey, "like");
    // A skin tone or VS16 doesn't change the id, so a removal finds the same reaction.
    assert.equal(inboundRcsReaction("👋🏽", true).idKey, inboundRcsReaction("👋", false).idKey);
    // Empty, oversized, or non-emoji text keeps the old nearest-classic mapping.
    assert.deepEqual(inboundRcsReaction("", false), { idKey: "like", associatedMessageType: "like" });
    assert.equal(inboundRcsReaction("🦄".repeat(20), false).associatedMessageType, "like");
    assert.equal(inboundRcsReaction("abc", false).associatedMessageType, "like");
    assert.equal(inboundRcsReaction("x".repeat(65) + "🦄", false).associatedMessageType, "like");
});
