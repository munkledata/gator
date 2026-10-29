/**
 * iPhone voice messages are Core Audio Format files ("Audio Message.caf", usually Opus inside).
 * Android's media players cannot open CAF, so the download route serves these as AAC in an MPEG-4
 * (.m4a) file converted by macOS's own afconvert (see cafAudioConversion.ts), and the attachment
 * list describes them that way so clients render a playable audio attachment.
 *
 * chat.db leaves `mime_type` empty for voice messages; the uti and the file name carry the type.
 */

export const CAF_UTI = "com.apple.coreaudio-format";
export const CONVERTED_CAF_MIME_TYPE = "audio/mp4";

/** The chat.db fields both the attachment list and the download route judge a voice message by. */
export interface CafAudioHints {
    uti?: string | null;
    mimeType?: string | null;
    transferName?: string | null;
}

/**
 * True when any of the attachment's type fields says Core Audio Format. The attachment list
 * (serializer) and the download route both decide through this one function, from the same three
 * chat.db columns, so a list entry described as .m4a is always one the route converts.
 */
export function isCafAudio(hints: CafAudioHints): boolean {
    if (hints.uti?.trim().toLowerCase() === CAF_UTI) return true;
    const mime = hints.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime === "audio/x-caf" || mime === "audio/caf") return true;
    return hasCafExtension(hints.transferName);
}

/** "Audio Message.caf" → "Audio Message.m4a"; a name without a .caf extension gains ".m4a". */
export function convertedCafTransferName(name: string | null | undefined): string | null {
    if (!name) return null;
    return hasCafExtension(name) ? `${name.slice(0, -4)}.m4a` : `${name}.m4a`;
}

function hasCafExtension(name: string | null | undefined): boolean {
    return typeof name === "string" && name.length > 4 && name.toLowerCase().endsWith(".caf");
}
