/**
 * Keep a message push under FCM's hard 4,096-byte limit for a data message.
 *
 * FCM refuses a larger data map (all keys and values, UTF-8) with HTTP 400. That is not a dead
 * target and is not retried, so the push is simply lost. iMessage allows very long bodies, and
 * the per-device encryption frame plus base64 adds about a third, so a long message overflows
 * easily. Web Push carries the same capped payload, and WebPushSender refuses any body that is
 * still too large for its single encrypted record.
 *
 * Over budget, the push first drops what the phone can fetch later: the formatted copy of the
 * text (attributedBody), link previews (payloadData) and edit history (messageSummaryInfo).
 * chats[], the handle, guids and dates always stay, so the phone can place the message (only
 * "drop", below, also leaves out dateEdited). The summary of an unsent message stays too: the
 * phone reads its retractedParts.
 *
 * `textTruncated: true` tells the phone to fetch the full message. It runs a chat sync for a
 * new-message with textTruncated. The phone keeps its stored copy of any of those fields that an
 * update leaves out.
 *
 * If that is not enough, the text and the attachment list are next. Each attachment adds about
 * 220 bytes and the rest of a message about 1,000, so a message with 7 or more photos stays over
 * the budget on the list alone. A left-out list is the `attachments` KEY itself, never an empty
 * list, which would say the message has no attachments; the phone adds or removes no attachment
 * for a missing list.
 * - A new message ("shorten") leaves out the list first, so a photo caption survives, and only
 *   then shortens the text, so the notification keeps a preview. Its chat sync brings the list.
 * - An update ("drop") empties its text first: the phone keeps its stored text when an update's
 *   text is empty, but would store a cut text as the whole message. An update that brings new
 *   attachment details (a finished transfer, say) so keeps them. Only if the list alone is too big
 *   is it left out instead, keeping the text when that then fits (a short edit of a message with
 *   many photos), and both go when even that is too big.
 * The text of an unsent message is never touched, and it keeps its list too; with many photos its
 * push can still be too big and is refused, and the phone catches up at its next sync.
 *
 * "drop" leaves out dateEdited whenever it empties the text. The phone clears an old formatted
 * copy only when an edit arrives with its text and a newer dateEdited, so storing the date alone
 * would keep showing the old wording for good. The phone applies both copies of an update, the
 * lean push and the full one, in the order they arrive. So when the lean push of a long edit comes
 * first, the phone shows the text from before the edit, with no new edit date, until the full copy
 * or the next sync.
 *
 * The default budget (2,500 bytes of DTO JSON) leaves room for the FCM envelope keys, the
 * encryption frame and base64, so the encrypted data map stays under 4,096 bytes.
 */

const DEFAULT_MAX_BYTES = 2500;

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

type CappedPushPayload<T> = T & { textTruncated?: boolean };

/**
 * Return `dto` unchanged when it already fits. Otherwise return a copy without the fields the
 * phone can fetch later, marked `textTruncated: true`; if that is still too big, a new message
 * also loses its attachment list and then has its text shortened ("shorten"), and an update has
 * its text emptied, with its edit date, or loses its list ("drop"; see the header). Pure — never
 * mutates the input.
 */
export function capMessagePushPayload<T extends Record<string, unknown>>(
    dto: T,
    maxBytes: number = DEFAULT_MAX_BYTES,
    longText: "shorten" | "drop" = "shorten"
): CappedPushPayload<T> {
    if (utf8Len(JSON.stringify(dto)) <= maxBytes) return dto;

    const summary = dto["messageSummaryInfo"];
    const retractedParts =
        typeof summary === "object" && summary !== null
            ? (summary as { retractedParts?: unknown }).retractedParts
            : undefined;
    const retracted = dto["dateRetracted"] != null || (Array.isArray(retractedParts) && retractedParts.length > 0);

    const lean: Record<string, unknown> = { ...dto, textTruncated: true };
    delete lean["attributedBody"];
    delete lean["payloadData"];
    if (!retracted) delete lean["messageSummaryInfo"];
    const fits = (candidate: Record<string, unknown>): boolean => utf8Len(JSON.stringify(candidate)) <= maxBytes;
    if (retracted || fits(lean)) return lean as CappedPushPayload<T>;
    if (longText === "drop") {
        // The phone must never record an edit date without the edited text; it keeps its stored
        // dateEdited when the field is absent.
        const withoutText: Record<string, unknown> = { ...lean, text: "" };
        delete withoutText["dateEdited"];
        if (fits(withoutText)) return withoutText as CappedPushPayload<T>;
        // The list alone is too big. Leave out the key itself, not an empty list (see the header).
        const withoutList: Record<string, unknown> = { ...lean };
        delete withoutList["attachments"];
        if (fits(withoutList)) return withoutList as CappedPushPayload<T>;
        delete withoutText["attachments"];
        return withoutText as CappedPushPayload<T>;
    }
    // The key itself, not an empty list (see the header).
    delete lean["attachments"];
    if (fits(lean)) return lean as CappedPushPayload<T>;

    const text = typeof dto["text"] === "string" ? (dto["text"] as string) : "";
    // Measure everything EXCEPT the text so we know how many bytes the body can spend on it. The
    // ellipsis ("…" = 3 UTF-8 bytes) plus a small safety margin is reserved.
    const skeletonBytes = utf8Len(JSON.stringify({ ...lean, text: "" }));
    const budget = Math.max(0, maxBytes - skeletonBytes - 8);

    let truncated = "";
    let used = 0;
    for (const ch of text) {
        const b = utf8Len(JSON.stringify(ch)) - 2; // subtract the surrounding JSON quotes
        if (used + b > budget) break;
        truncated += ch;
        used += b;
    }
    lean["text"] = truncated ? `${truncated}…` : "";
    return lean as CappedPushPayload<T>;
}
