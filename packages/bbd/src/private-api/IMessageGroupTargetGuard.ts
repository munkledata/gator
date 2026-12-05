import { CHAT_STYLE } from "../data/imessage/appleConstants";

/**
 * M1: bbd's own proof that a Private API group command targets a real iMessage group.
 *
 * The FP-006 Messages helper resolves chat aliases: a request for `iMessage;+;X` may act on a chat
 * stored as `any;+;X`, and this Mac stores many SMS and RCS groups as `any;+;...`. Without this
 * check, the only thing keeping group commands off those groups would be IMCore reporting a
 * service other than iMessage for them. So before any group frame is written to the helper socket,
 * the Messages transport (PrivateApiTransport.ts) calls {@link checkHelperRequestGroupTarget}, and
 * every narrow sender reaches the helper only through that transport.
 */

/**
 * How each Messages helper action addresses a chat. Every action in HELPER_ACTIONS_BY_ROLE.messages
 * must be listed here (test/imessageGroupTargetGuard.test.ts walks the whole list), so a new action
 * cannot reach the helper without someone deciding whether it is a group command.
 *
 * - "group": only ever a group command. The frame must name a group chat that chat.db proves.
 * - "group-or-direct": a group command when its chatGuid is `...;+;...`, which then needs the proof.
 * - "direct": its sender accepts only one-to-one chats.
 * - "no-chat": it names no existing chat.
 *
 * Whatever the label, any frame whose chatGuid is group-shaped (`;+;`) needs the proof.
 */
export const HELPER_ACTION_CHAT_SCOPE: Readonly<Record<string, "group" | "group-or-direct" | "direct" | "no-chat">> =
    Object.freeze({
        "check-imessage-availability": "no-chat",
        "get-account-info": "no-chat",
        "modify-active-alias": "no-chat",
        "create-chat": "no-chat",
        "mark-chat-read": "direct",
        "mark-chat-unread": "direct",
        "start-typing": "direct",
        "stop-typing": "direct",
        "send-narrow-plain-message": "direct",
        "send-narrow-formatted-message": "direct",
        "send-narrow-effect": "direct",
        "send-narrow-reply": "direct",
        "send-narrow-reaction": "direct",
        "send-narrow-contact": "direct",
        "send-narrow-location": "direct",
        "send-attachment": "direct",
        "edit-narrow-message": "direct",
        "unsend-narrow-message": "direct",
        "send-narrow-mention": "group",
        "delete-narrow-whole-message": "group-or-direct",
        "rename-narrow-group": "group",
        "set-narrow-group-photo": "group",
        "remove-narrow-group-photo": "group",
        "add-narrow-group-participant": "group",
        "remove-narrow-group-participant": "group",
        "leave-narrow-group": "group",
        // FP-006
        "send-narrow-tapback": "group-or-direct",
        "send-narrow-part-reply": "group-or-direct",
        "edit-narrow-group-message": "group",
        "unsend-narrow-group-message": "group",
        "send-narrow-group-effect": "group",
        "send-narrow-group-formatted-message": "group",
        "mark-narrow-group-read": "group",
        "mark-narrow-group-unread": "group",
        "send-narrow-group-contact": "group",
        "send-narrow-group-location": "group",
        "send-narrow-attachments": "group-or-direct",
        "send-narrow-subject-message": "group-or-direct",
        "clear-narrow-group-name": "group",
        // It names no existing chat: the helper finds or makes the group and proves it itself.
        "create-narrow-imessage-group": "no-chat"
    });

/** The one chat.db read the guard needs. ChatReader.getChatByGuid is read-only. */
export interface IMessageGroupTargetReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
}

/**
 * - "not_group_target": the frame is not a group command; the guard has nothing to prove.
 * - "allowed": chat.db proves exactly one iMessage group (style 43, service iMessage) for it.
 * - "refused": the target is missing, ambiguous, not iMessage, not a group, or malformed.
 * - "unavailable": chat.db could not be read, so nothing can be proved right now.
 */
export type HelperGroupTargetVerdict = "not_group_target" | "allowed" | "refused" | "unavailable";

const ALIASABLE_GROUP_GUID = /^(?:iMessage|any);\+;(.+)$/s;

function isGroupShaped(chatGuid: unknown): boolean {
    return typeof chatGuid === "string" && chatGuid.includes(";+;");
}

/**
 * Prove one group target the way the helper resolves it: by the alias pair `iMessage;+;X` and
 * `any;+;X`, i.e. by chat identifier X. Exactly one of the two rows may exist, and it must be a group
 * (style 43) on the iMessage service whose chat_identifier (when the column exists) is X. No row, or
 * both rows, is a refusal: with both, bbd cannot know which one the helper would act on.
 */
export function proveIMessageGroupTarget(
    reader: IMessageGroupTargetReader | undefined,
    chatGuid: unknown
): Exclude<HelperGroupTargetVerdict, "not_group_target"> {
    if (typeof chatGuid !== "string" || Buffer.byteLength(chatGuid, "utf8") > 1024) return "refused";
    const match = ALIASABLE_GROUP_GUID.exec(chatGuid);
    if (!match) return "refused";
    const chatIdentifier = match[1]!;
    if (reader === undefined) return "unavailable";

    const candidates: { guid: string; row: Record<string, unknown> }[] = [];
    try {
        for (const guid of [`iMessage;+;${chatIdentifier}`, `any;+;${chatIdentifier}`]) {
            const row = reader.getChatByGuid(guid);
            if (row !== undefined && row !== null) candidates.push({ guid, row });
        }
    } catch {
        return "unavailable";
    }
    if (candidates.length !== 1) return "refused";

    const { guid, row } = candidates[0]!;
    if (row["guid"] !== guid || row["service_name"] !== "iMessage" || row["style"] !== CHAT_STYLE.GROUP) {
        return "refused";
    }
    const storedIdentifier = row["chat_identifier"];
    if (storedIdentifier !== undefined && storedIdentifier !== chatIdentifier) return "refused";
    return "allowed";
}

/**
 * The single shared M1 guard, called by the Messages transport before it writes any frame. A frame
 * is a group command when its action is a "group" action or its chatGuid is group-shaped; every
 * group command needs {@link proveIMessageGroupTarget} to answer "allowed".
 */
export function checkHelperRequestGroupTarget(
    reader: IMessageGroupTargetReader | undefined,
    request: { action: string; data?: Record<string, unknown> }
): HelperGroupTargetVerdict {
    const chatGuid = request.data?.["chatGuid"];
    const groupAction = Object.hasOwn(HELPER_ACTION_CHAT_SCOPE, request.action)
        ? HELPER_ACTION_CHAT_SCOPE[request.action] === "group"
        : false;
    if (!groupAction && !isGroupShaped(chatGuid)) return "not_group_target";
    return proveIMessageGroupTarget(reader, chatGuid);
}
