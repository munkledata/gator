/**
 * Keep a push DTO under FCM's hard 4096-byte data-message cap by trimming the message `text`.
 *
 * FCM v1 rejects a data message whose `data` map (all keys + values, UTF-8) exceeds 4096 bytes with
 * HTTP 400 — which is NOT a dead target and (before the send-retry) was not retried, so the push was
 * silently dropped and no notification arrived. iMessage allows very long bodies, and with
 * the per-device AEAD frame + base64 inflate the payload ~33%, so a long text message overflows
 * easily. The Web Push path already enforces a size cap; the FCM path did not.
 *
 * Only `text` is trimmed — chats[]/handle/guids/timestamps are preserved so the app can still place
 * the message in its conversation and re-fetch the full body on chat open (ensureChatSynced). The
 * notification preview shows at most one line anyway, so a trimmed preview is invisible in practice.
 * `textTruncated: true` is added as an additive marker (older/other clients ignore unknown fields).
 *
 * The default budget (2500 bytes of DTO JSON) is deliberately conservative: it leaves headroom for
 * the `{ type, data, encrypted, encryptionType }` envelope keys AND the ~1.34× base64 + 29-byte AEAD
 * frame, so the assembled encrypted `data` map stays comfortably under 4096.
 */

const DEFAULT_MAX_BYTES = 2500;

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * Return `dto` unchanged when it already fits, or a shallow copy with a byte-trimmed `text`
 * (and `textTruncated: true`) when it doesn't. Pure — never mutates the input.
 */
export function capMessagePushPayload<T extends Record<string, unknown>>(
    dto: T,
    maxBytes: number = DEFAULT_MAX_BYTES
): T & { textTruncated?: boolean } {
    if (utf8Len(JSON.stringify(dto)) <= maxBytes) return dto;

    const text = typeof dto["text"] === "string" ? (dto["text"] as string) : "";
    // Measure everything EXCEPT the text so we know how many bytes the body can spend on it. The
    // ellipsis ("…" = 3 UTF-8 bytes) plus a small safety margin is reserved.
    const skeletonBytes = utf8Len(JSON.stringify({ ...dto, text: "", textTruncated: true }));
    const budget = Math.max(0, maxBytes - skeletonBytes - 8);

    let truncated = "";
    let used = 0;
    for (const ch of text) {
        const b = utf8Len(JSON.stringify(ch)) - 2; // subtract the surrounding JSON quotes
        if (used + b > budget) break;
        truncated += ch;
        used += b;
    }
    return { ...dto, text: truncated ? `${truncated}…` : "", textTruncated: true };
}
