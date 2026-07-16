import type { AttachmentV1 } from "@bluebubbles/protocol";

/**
 * The canonical wire shape lives in `@bluebubbles/protocol` (the frozen v1 contract).
 * Re-exported under the legacy name for back-compat; {@link serializeAttachment} is
 * annotated to return it, so `tsc` enforces field-for-field conformance.
 */
export type { AttachmentV1 as AttachmentResponse } from "@bluebubbles/protocol";

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);
const bool = (v: unknown): boolean => v === 1 || v === true;

/** Pixel dimensions the caller resolved for an image attachment (see AttachmentDimensionService). */
export interface AttachmentDimensions {
    width: number;
    height: number;
}

/**
 * Project a raw chat.db `attachment` row into the v1 DTO. chat.db carries no pixel
 * dimensions, so `dims` — computed from the file by the caller (images only, cached) — is
 * threaded in when available; absent/null leaves `height`/`width` null (byte-identical to a
 * server that never resolves dimensions).
 */
export function serializeAttachment(row: Record<string, unknown>, dims?: AttachmentDimensions | null): AttachmentV1 {
    const out: AttachmentV1 = {
        guid: str(row["guid"]) ?? "",
        uti: str(row["uti"]),
        mimeType: str(row["mime_type"]),
        transferName: str(row["transfer_name"]),
        totalBytes: numOrNull(row["total_bytes"]),
        isSticker: bool(row["is_sticker"]),
        hideAttachment: bool(row["hide_attachment"]),
        height: dims?.height ?? null,
        width: dims?.width ?? null
    };
    // Genmoji metadata (macOS 15.1+): emit each key only when the column holds a non-empty
    // string, mirroring serializeChat's backgroundChannelGuid. A non-Genmoji attachment (or an
    // older macOS that never projected the column) omits the keys entirely — byte-identical wire.
    const emojiId = str(row["emoji_image_content_identifier"]);
    if (emojiId) out.emojiImageContentIdentifier = emojiId;
    const emojiDesc = str(row["emoji_image_short_description"]);
    if (emojiDesc) out.emojiImageShortDescription = emojiDesc;
    return out;
}
