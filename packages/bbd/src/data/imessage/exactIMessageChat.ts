import { CHAT_STYLE } from "./appleConstants";

/**
 * True only when `chat` (a row read from chat.db) is exactly the iMessage chat a request named:
 * the same guid (letter case included), service "iMessage", and a style that `kind` allows:
 * CHAT_STYLE.DIRECT (one-to-one) for "direct", CHAT_STYLE.GROUP for "group", either one for
 * "direct-or-group". The style must be that exact number; a missing row is never exact.
 *
 * When this returns true, TypeScript also knows `chat` is a row and not undefined.
 */
export function isExactIMessageChat(
    chat: Record<string, unknown> | undefined,
    chatGuid: string,
    kind: "direct" | "group" | "direct-or-group"
): chat is Record<string, unknown> {
    if (!chat) return false;
    if (chat["guid"] !== chatGuid || chat["service_name"] !== "iMessage") return false;
    const style = chat["style"];
    if (kind === "direct") return style === CHAT_STYLE.DIRECT;
    if (kind === "group") return style === CHAT_STYLE.GROUP;
    return style === CHAT_STYLE.DIRECT || style === CHAT_STYLE.GROUP;
}

/**
 * Read one chat row from chat.db. If the read fails, throw the error `unavailable` makes (the
 * action's own "temporarily unavailable" error): a failed read cannot prove the exact target, so
 * the action must not go ahead. Returns undefined when chat.db has no such chat.
 */
export function readChatRowOrThrow(
    reader: { getChatByGuid(guid: string): Record<string, unknown> | undefined },
    chatGuid: string,
    unavailable: () => Error
): Record<string, unknown> | undefined {
    try {
        return reader.getChatByGuid(chatGuid);
    } catch {
        throw unavailable();
    }
}
