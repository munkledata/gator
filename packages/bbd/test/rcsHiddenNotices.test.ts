import { test } from "node:test";
import assert from "node:assert/strict";
import { hiddenRcsNoticeStatuses, isHiddenRcsNotice } from "../src/rcs/rcsHiddenNotices";

// The names Go's gmproto (mautrix-gmessages v0.2605.0) prints for the statuses its
// shouldIgnoreStatus leaves out, as the sidecar sends them in `statusRaw`.
const ONE_TO_ONE_ONLY = [
    "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT",
    "TOMBSTONE_PROTOCOL_SWITCH_TO_RCS",
    "TOMBSTONE_PROTOCOL_SWITCH_TO_ENCRYPTED_RCS",
    "TOMBSTONE_PROTOCOL_SWITCH_TO_ENCRYPTED_RCS_INFO",
    "TOMBSTONE_ONE_ON_ONE_SMS_CREATED",
    "TOMBSTONE_ONE_ON_ONE_RCS_CREATED",
    "TOMBSTONE_ENCRYPTED_ONE_ON_ONE_RCS_CREATED",
    "MESSAGE_STATUS_TOMBSTONE_PROTOCOL_SWITCH_TEXT_TO_E2EE",
    "MESSAGE_STATUS_TOMBSTONE_PROTOCOL_SWITCH_E2EE_TO_TEXT",
    "MESSAGE_STATUS_TOMBSTONE_PROTOCOL_SWITCH_RCS_TO_E2EE",
    "MESSAGE_STATUS_TOMBSTONE_PROTOCOL_SWITCH_E2EE_TO_RCS"
];
const EVERY_CHAT = [
    "MESSAGE_STATUS_TOMBSTONE_ENCRYPTED_GROUP_CREATED",
    "MESSAGE_STATUS_TOMBSTONE_GROUP_PROTOCOL_SWITCH_E2EE_TO_RCS",
    "MESSAGE_STATUS_TOMBSTONE_GROUP_PROTOCOL_SWITCH_RCS_TO_E2EE",
    "TOMBSTONE_RCS_GROUP_CREATED",
    "TOMBSTONE_MMS_GROUP_CREATED",
    "TOMBSTONE_SMS_BROADCAST_CREATED",
    "MESSAGE_STATUS_TOMBSTONE_PARTICIPANT_THEME_CHANGE",
    "TOMBSTONE_SHOW_LINK_PREVIEWS",
    "MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED"
];

test("the hidden lists are exactly mautrix's: one-to-one chats hide both lists, groups only the every-chat list", () => {
    assert.deepEqual([...hiddenRcsNoticeStatuses(false)].sort(), [...ONE_TO_ONE_ONLY, ...EVERY_CHAT].sort());
    assert.deepEqual([...hiddenRcsNoticeStatuses(true)].sort(), [...EVERY_CHAT].sort());
});

test("isHiddenRcsNotice hides a protocol switch only in one-to-one chats and a group notice everywhere", () => {
    assert.equal(isHiddenRcsNotice("TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT", false), true);
    assert.equal(isHiddenRcsNotice("TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT", true), false);
    assert.equal(isHiddenRcsNotice("TOMBSTONE_RCS_GROUP_CREATED", false), true);
    assert.equal(isHiddenRcsNotice("TOMBSTONE_RCS_GROUP_CREATED", true), true);
});

test("isHiddenRcsNotice keeps ordinary messages, other notices and unknown values", () => {
    for (const statusRaw of [
        "OUTGOING_COMPLETE",
        "INCOMING_COMPLETE",
        "MESSAGE_DELETED",
        "TOMBSTONE_PARTICIPANT_JOINED",
        "214",
        "",
        "tombstone_protocol_switch_to_text"
    ]) {
        assert.equal(isHiddenRcsNotice(statusRaw, false), false, statusRaw);
        assert.equal(isHiddenRcsNotice(statusRaw, true), false, statusRaw);
    }
    assert.equal(isHiddenRcsNotice(undefined, false), false);
    assert.equal(isHiddenRcsNotice(null, false), false);
    assert.equal(isHiddenRcsNotice(214, false), false);
});
