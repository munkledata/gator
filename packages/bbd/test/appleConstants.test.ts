import { test } from "node:test";
import assert from "node:assert/strict";
import {
    COCOA_EPOCH_UNIX_MS,
    appleDateToUnixMs,
    unixMsToAppleNanos,
    REACTION_TYPES,
    isReaction,
    isEmojiReaction,
    ITEM_TYPE,
    GROUP_ACTION_TYPE,
    GROUP_EVENT_ACTION,
    SCHEDULE_TYPE,
    SCHEDULE_STATE_PENDING,
    isPendingScheduled
} from "../src/data/imessage/appleConstants";

test("Cocoa epoch is 2001-01-01T00:00:00Z", () => {
    assert.equal(COCOA_EPOCH_UNIX_MS, Date.UTC(2001, 0, 1));
});

test("appleDateToUnixMs handles nanosecond timestamps (modern macOS)", () => {
    // 2001-01-01 + 1e9 ns (= 1 second) -> epoch + 1000 ms
    assert.equal(appleDateToUnixMs(1_000_000_000, "nanoseconds"), COCOA_EPOCH_UNIX_MS + 1000);
    // auto-detects a large value as nanoseconds
    const nowNanos = unixMsToAppleNanos(Date.UTC(2026, 0, 1));
    assert.equal(appleDateToUnixMs(nowNanos), Date.UTC(2026, 0, 1));
});

test("appleDateToUnixMs handles legacy second timestamps", () => {
    assert.equal(appleDateToUnixMs(60, "seconds"), COCOA_EPOCH_UNIX_MS + 60_000);
    assert.equal(appleDateToUnixMs(60), COCOA_EPOCH_UNIX_MS + 60_000); // auto: small -> seconds
});

test("appleDateToUnixMs returns null for the 0/absent sentinel", () => {
    assert.equal(appleDateToUnixMs(0), null);
    assert.equal(appleDateToUnixMs(null), null);
    assert.equal(appleDateToUnixMs(undefined), null);
});

test("reaction code mapping", () => {
    assert.equal(REACTION_TYPES[2000], "love");
    assert.equal(REACTION_TYPES[3000], "-love");
    assert.equal(isReaction(2003), true);
    assert.equal(isReaction(0), false);
    assert.equal(isReaction(null), false);
});

test("emoji + sticker tapback codes (macOS 15+) are 2006=emoji / 2007=sticker (not transposed)", () => {
    // Verified against Apple chat.db (imessage-exporter get_tapback): 2006/3006 carry the
    // emoji glyph; 2007/3007 are sticker tapbacks.
    assert.equal(REACTION_TYPES[2006], "emoji");
    assert.equal(REACTION_TYPES[3006], "-emoji");
    assert.equal(REACTION_TYPES[2007], "sticker");
    assert.equal(REACTION_TYPES[3007], "-sticker");
    // isReaction still covers the extended range.
    assert.equal(isReaction(2006), true);
    assert.equal(isReaction(3007), true);
    // isEmojiReaction fires only for the emoji add/remove codes.
    assert.equal(isEmojiReaction(2006), true);
    assert.equal(isEmojiReaction(3006), true);
    assert.equal(isEmojiReaction(2007), false); // sticker
    assert.equal(isEmojiReaction(2000), false); // classic
    assert.equal(isEmojiReaction(null), false);
});

test("item_type constants cover the system/group item kinds (schema-gaps P5)", () => {
    // Verified against imessage-exporter Variant/GroupAction + Apple IMDPersistence.
    assert.equal(ITEM_TYPE.MESSAGE, 0);
    assert.equal(ITEM_TYPE.PARTICIPANT_CHANGE, 1);
    assert.equal(ITEM_TYPE.GROUP_NAME_CHANGE, 2);
    // Renamed from GROUP_ICON_CHANGE: item_type=3 is a group-event FAMILY, not just an icon change.
    assert.equal(ITEM_TYPE.GROUP_EVENT, 3);
    assert.equal(ITEM_TYPE.SHARED_LOCATION, 4);
    assert.equal(ITEM_TYPE.KEPT_AUDIO_MESSAGE, 5);
    assert.equal(ITEM_TYPE.SHAREPLAY, 6);
    // The old, misleading name is gone — nothing in-repo consumed it (bbd is a private package).
    assert.equal("GROUP_ICON_CHANGE" in ITEM_TYPE, false);
});

test("group_action_type discriminates item_type=1 participant add/remove", () => {
    assert.equal(GROUP_ACTION_TYPE.ADD, 0);
    assert.equal(GROUP_ACTION_TYPE.REMOVE, 1);
});

test("group_event_action discriminates item_type=3; only HIGH-confidence values are named (schema-gaps P5)", () => {
    assert.equal(GROUP_EVENT_ACTION.PARTICIPANT_LEFT, 0);
    assert.equal(GROUP_EVENT_ACTION.ICON_SET, 1);
    assert.equal(GROUP_EVENT_ACTION.ICON_REMOVED, 2);
    assert.equal(GROUP_EVENT_ACTION.BACKGROUND_CHANGED, 4);
    assert.equal(GROUP_EVENT_ACTION.BACKGROUND_REMOVED, 6);
    // group_action_type 3 and 5 are observed on-device but semantically unconfirmed — they are
    // deliberately NOT shipped as named constants (a wrong name is worse than none). Guard so a
    // future edit can't quietly promote them.
    const namedValues = Object.values(GROUP_EVENT_ACTION) as number[];
    assert.equal(namedValues.includes(3), false);
    assert.equal(namedValues.includes(5), false);
});

test("Send-Later (schedule) constants + isPendingScheduled predicate (schema-gaps P2)", () => {
    // Verified against Apple IMDPersistence IMDDatabase.m pending-list query
    // (schedule_type == 2 AND schedule_state IN (1,2)).
    assert.equal(SCHEDULE_TYPE.SCHEDULED, 2);
    assert.equal(SCHEDULE_TYPE.NONE, 0);
    assert.deepEqual([...SCHEDULE_STATE_PENDING].sort((a, b) => a - b), [1, 2]);

    // Pending: schedule_type 2, schedule_state in {1,2}, not yet sent.
    assert.equal(isPendingScheduled({ schedule_type: 2, schedule_state: 1, is_sent: 0 }), true);
    assert.equal(isPendingScheduled({ schedule_type: 2, schedule_state: 2, is_sent: 0 }), true);

    // The is_sent BELT: once actually sent, NEVER pending regardless of schedule_state (whose at-send
    // transition is unconfirmed) — this is what provably ends suppression.
    assert.equal(isPendingScheduled({ schedule_type: 2, schedule_state: 1, is_sent: 1 }), false);
    assert.equal(isPendingScheduled({ schedule_type: 2, schedule_state: 2, is_sent: true }), false);

    // Not a scheduled message, or a non-pending schedule_state.
    assert.equal(isPendingScheduled({ schedule_type: 0, schedule_state: 0, is_sent: 0 }), false);
    assert.equal(isPendingScheduled({ schedule_type: 2, schedule_state: 3, is_sent: 0 }), false);

    // Absent columns (older macOS) → predicate false → no suppression, no behavior change.
    assert.equal(isPendingScheduled({}), false);
    assert.equal(isPendingScheduled({ guid: "g", is_sent: 0 }), false);
});
