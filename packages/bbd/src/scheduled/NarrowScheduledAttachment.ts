import path from "node:path";
import { isCanonicalBase64 } from "@bluebubbles/admin-contract";
import { IMESSAGE_ATTACHMENT_CAPTION_MAX_UTF8_BYTES } from "../private-api/IMessageAttachmentUploader";

/** Keep the JSON request comfortably below the server's 1 MiB body limit. */
export const NARROW_SCHEDULED_ATTACHMENT_MAX_BYTES = 512 * 1024;

export interface NarrowScheduledAttachmentInput {
    chatGuid: string;
    text: string;
    attachmentName: string;
    attachmentData: string;
    schedule?: { type: "once" | "recurring" };
    subject?: string;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
}

/** Validate both at admission and immediately before a due dispatch. Never trust stored bytes alone. */
export function validateNarrowScheduledAttachment(input: NarrowScheduledAttachmentInput): Buffer {
    const invalid = (message: string): Error => new Error(message);
    if (
        typeof input.chatGuid !== "string" ||
        !/^(?:iMessage|any);-;.+$/.test(input.chatGuid) ||
        input.chatGuid.includes("\0") ||
        input.chatGuid.includes("\r") ||
        input.chatGuid.includes("\n") ||
        Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
        Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid
    ) {
        throw invalid("scheduled attachment requires an existing one-to-one iMessage chat");
    }
    if (
        input.schedule?.type === "recurring" ||
        input.subject !== undefined ||
        input.effectId !== undefined ||
        input.selectedMessageGuid !== undefined ||
        input.partIndex !== undefined
    ) {
        throw invalid("scheduled attachments support one-time plain sends only");
    }
    if (
        typeof input.text !== "string" ||
        (input.text.length > 0 && input.text.trim().length === 0) ||
        Buffer.byteLength(input.text, "utf8") > IMESSAGE_ATTACHMENT_CAPTION_MAX_UTF8_BYTES ||
        Buffer.from(input.text, "utf8").toString("utf8") !== input.text
    ) {
        throw invalid("scheduled attachment caption is invalid");
    }
    const name = input.attachmentName;
    if (
        typeof name !== "string" ||
        name.length === 0 ||
        name === "." ||
        name === ".." ||
        path.basename(name) !== name ||
        name.includes("\\") ||
        name.includes("\0") ||
        Buffer.byteLength(name, "utf8") > 255 ||
        Buffer.from(name, "utf8").toString("utf8") !== name
    ) {
        throw invalid("scheduled attachment filename is invalid");
    }
    const extension = path.extname(name).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".pdf"].includes(extension)) {
        throw invalid("scheduled attachment must be a JPEG, PNG, or PDF");
    }
    const encoded = input.attachmentData;
    if (
        typeof encoded !== "string" ||
        encoded.length === 0 ||
        encoded.length > Math.ceil(NARROW_SCHEDULED_ATTACHMENT_MAX_BYTES / 3) * 4 ||
        !isCanonicalBase64(encoded)
    ) {
        throw invalid("scheduled attachment data must be canonical base64 no larger than 512 KiB");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length === 0 || bytes.length > NARROW_SCHEDULED_ATTACHMENT_MAX_BYTES) {
        throw invalid("scheduled attachment exceeds the 512 KiB limit");
    }
    const jpeg =
        (extension === ".jpg" || extension === ".jpeg") &&
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff;
    const png =
        extension === ".png" &&
        bytes.length >= 8 &&
        bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const pdf =
        extension === ".pdf" && bytes.length >= 8 && /^%PDF-[0-9]\.[0-9]$/.test(bytes.subarray(0, 8).toString("ascii"));
    if (!jpeg && !png && !pdf) {
        throw invalid("scheduled attachment type does not match its file contents");
    }
    return bytes;
}
