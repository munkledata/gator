/**
 * Google's protocol and setup notices, which are not messages. Google Messages shows each as a
 * small grey line, for example "Texting with X (SMS/MMS)" when a one-to-one chat moves to SMS.
 * Gator has no place for such a line, so the app showed each one as a text the owner had sent.
 *
 * These are exactly the statuses mautrix-gmessages leaves out (v0.2605.0,
 * pkg/connector/handlegmessages.go `shouldIgnoreStatus`): the first list only in one-to-one chats,
 * the second in every chat. Each entry is the sidecar's `statusRaw`, Google's name for the status.
 *
 * bbd still STORES these notices like any other message: the catch-up sweep decides where to stop
 * by finding messages it already holds, so leaving them unstored would change that logic. They are
 * left out only of what the app is sent: chat previews, chat message pages, and live or recovered
 * message events.
 */
const HIDDEN_IN_ONE_TO_ONE_CHATS = [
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
] as const;

const HIDDEN_IN_EVERY_CHAT = [
    "MESSAGE_STATUS_TOMBSTONE_ENCRYPTED_GROUP_CREATED",
    "MESSAGE_STATUS_TOMBSTONE_GROUP_PROTOCOL_SWITCH_E2EE_TO_RCS",
    "MESSAGE_STATUS_TOMBSTONE_GROUP_PROTOCOL_SWITCH_RCS_TO_E2EE",
    "TOMBSTONE_RCS_GROUP_CREATED",
    "TOMBSTONE_MMS_GROUP_CREATED",
    "TOMBSTONE_SMS_BROADCAST_CREATED",
    "MESSAGE_STATUS_TOMBSTONE_PARTICIPANT_THEME_CHANGE",
    "TOMBSTONE_SHOW_LINK_PREVIEWS",
    "MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED"
] as const;

const HIDDEN_IN_GROUPS: readonly string[] = Object.freeze([...HIDDEN_IN_EVERY_CHAT]);
const HIDDEN_IN_ONE_TO_ONE: readonly string[] = Object.freeze([...HIDDEN_IN_ONE_TO_ONE_CHATS, ...HIDDEN_IN_EVERY_CHAT]);

/** The `statusRaw` values the app is not sent, for a group chat or a one-to-one chat. */
export function hiddenRcsNoticeStatuses(isGroup: boolean): readonly string[] {
    return isGroup ? HIDDEN_IN_GROUPS : HIDDEN_IN_ONE_TO_ONE;
}

/** True when a message with this `statusRaw` is a notice the app is not sent in that kind of chat. */
export function isHiddenRcsNotice(statusRaw: unknown, isGroup: boolean): boolean {
    return typeof statusRaw === "string" && hiddenRcsNoticeStatuses(isGroup).includes(statusRaw);
}
