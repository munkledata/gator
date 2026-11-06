import type { AttachmentV1 } from "@bluebubbles/protocol";
import { CONVERTED_CAF_MIME_TYPE, convertedCafTransferName, isCafAudio } from "../data/imessage/cafAudio";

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
    /** A Live Photo: the still has a motion clip beside it (`GET /attachment/:guid/live`). */
    livePhoto?: true;
}

/**
 * Project a raw chat.db `attachment` row into the v1 DTO. chat.db carries no pixel
 * dimensions, so `dims` — computed from the file by the caller (images only, cached) — is
 * threaded in when available; absent/null leaves `height`/`width` null (byte-identical to a
 * server that never resolves dimensions).
 */
export function serializeAttachment(
    row: Record<string, unknown>,
    dims?: AttachmentDimensions | null,
    options: { storedTypes?: boolean } = {}
): AttachmentV1 {
    const uti = str(row["uti"]);
    let mimeType = str(row["mime_type"]);
    let transferName = str(row["transfer_name"]);
    // A voice message (CAF; chat.db leaves its mime_type empty) downloads as converted AAC .m4a, so
    // describe it that way: clients then render it as playable audio. `uti` keeps the original type.
    // `storedTypes` (an export of the stored files) keeps the stored description.
    if (options.storedTypes !== true && isCafAudio({ uti, mimeType, transferName })) {
        mimeType = CONVERTED_CAF_MIME_TYPE;
        transferName = convertedCafTransferName(transferName);
    }
    const out: AttachmentV1 = {
        guid: str(row["guid"]) ?? "",
        uti,
        mimeType,
        transferName,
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
    // Live Photo: presence-driven like the Genmoji keys, so every other attachment is unchanged.
    if (dims?.livePhoto === true) out.hasLivePhoto = true;
    return out;
}
