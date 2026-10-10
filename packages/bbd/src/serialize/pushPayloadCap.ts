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
 * chats[], the handle, guids, attachments and dates always stay, so the phone can place the
 * message. The summary of an unsent message stays too: the phone reads its retractedParts.
 *
 * `textTruncated: true` tells the phone to fetch the full message. It runs a chat sync for a
 * new-message with textTruncated. The phone keeps its stored copy of any of those fields that an
 * update leaves out.
 *
 * The text is changed last, only when the message is still too big without those fields. A
 * new-message shortens it ("shorten"), so the notification keeps a preview. An update's text is
 * emptied, not cut ("drop"): the phone keeps its stored text when an update's text is empty, but
 * would store a cut text as the whole message. The text of an unsent message is never touched.
 *
 * The default budget (2,500 bytes of DTO JSON) leaves room for the FCM envelope keys, the
 * encryption frame and base64, so the encrypted data map stays under 4,096 bytes.
 */

const DEFAULT_MAX_BYTES = 2500;

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

type CappedPushPayload<T> = T & { textTruncated?: boolean };

/**
 * Return `dto` unchanged when it already fits. Otherwise return a copy without the fields the
 * phone can fetch later, marked `textTruncated: true`; if that is still too big, its text is
 * shortened ("shorten") or emptied ("drop"). Pure — never mutates the input.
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
    if (retracted || utf8Len(JSON.stringify(lean)) <= maxBytes) return lean as CappedPushPayload<T>;
    if (longText === "drop") {
        lean["text"] = "";
        return lean as CappedPushPayload<T>;
    }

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
