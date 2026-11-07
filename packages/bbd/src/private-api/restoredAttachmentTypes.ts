import fs from "node:fs/promises";
import path from "node:path";

/**
 * FP-006 "send-narrow-attachments" caps, mirrored from the helper's BBHNarrowFP006Validation.h and
 * advertised in server-info. 1000 MiB per file and per message since Nov 2026: Apple states no
 * iMessage limit, and the production Mac's Messages has already sent iMessage files of up to 969 MiB.
 */
export const IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES = 10;
export const IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES = 1000 * 1024 * 1024;
export const IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES = 1000 * 1024 * 1024;
export const IMESSAGE_RESTORED_TEXT_FILE_MAX_BYTES = 1024 * 1024;

export type RestoredAttachmentKind = "image" | "video" | "audio" | "document";

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);
const VIDEO_BRANDS = new Set([
    "qt  ",
    "isom",
    "iso2",
    "iso4",
    "iso5",
    "iso6",
    "mp41",
    "mp42",
    "M4V ",
    "avc1",
    "3gp4",
    "3gp5",
    "3gp6",
    "MSNV"
]);
const M4A_BRANDS = new Set(["M4A ", "isom", "mp42"]);
const ZIP_EXTENSIONS = new Set([".zip", ".docx", ".xlsx", ".pptx", ".pages", ".numbers", ".key"]);
const OLE_EXTENSIONS = new Set([".doc", ".xls", ".ppt"]);

const EXTENSION_KINDS: Readonly<Record<string, RestoredAttachmentKind>> = {
    ".png": "image",
    ".jpg": "image",
    ".jpeg": "image",
    ".gif": "image",
    ".heic": "image",
    ".heif": "image",
    ".mov": "video",
    ".mp4": "video",
    ".m4v": "video",
    ".m4a": "audio",
    ".mp3": "audio",
    ".aac": "audio",
    ".wav": "audio",
    ".caf": "audio",
    ".pdf": "document",
    ".zip": "document",
    ".docx": "document",
    ".xlsx": "document",
    ".pptx": "document",
    ".pages": "document",
    ".numbers": "document",
    ".key": "document",
    ".doc": "document",
    ".xls": "document",
    ".ppt": "document",
    ".rtf": "document",
    ".txt": "document",
    ".csv": "document"
};

/** The allowlisted kind for a file name's lowercase extension, or undefined (refused). */
export function restoredAttachmentKindForName(name: string): RestoredAttachmentKind | undefined {
    if (name.length === 0 || name.startsWith(".")) return undefined;
    const extension = path.extname(name).toLowerCase();
    return Object.hasOwn(EXTENSION_KINDS, extension) ? EXTENSION_KINDS[extension] : undefined;
}

function ftypBrand(head: Buffer): string | undefined {
    if (head.length < 12 || head.toString("latin1", 4, 8) !== "ftyp" || head.readUInt32BE(0) < 12) return undefined;
    return head.toString("latin1", 8, 12);
}

/** True when the leading bytes agree with the lowercase extension (the text kinds are checked whole). */
export function restoredAttachmentSignatureMatches(extension: string, head: Buffer): boolean {
    const startsWith = (bytes: number[]): boolean =>
        head.length >= bytes.length && bytes.every((byte, index) => head[index] === byte);
    const ascii = (offset: number, text: string): boolean =>
        head.length >= offset + text.length && head.toString("latin1", offset, offset + text.length) === text;
    switch (extension) {
        case ".png":
            return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        case ".jpg":
        case ".jpeg":
            return startsWith([0xff, 0xd8, 0xff]);
        case ".gif":
            return ascii(0, "GIF87a") || ascii(0, "GIF89a");
        case ".heic":
        case ".heif":
            return HEIF_BRANDS.has(ftypBrand(head) ?? "");
        case ".mov":
        case ".mp4":
        case ".m4v":
            return VIDEO_BRANDS.has(ftypBrand(head) ?? "");
        case ".m4a":
            return M4A_BRANDS.has(ftypBrand(head) ?? "");
        case ".mp3":
            return ascii(0, "ID3") || (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0);
        case ".aac":
            return head.length >= 2 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0;
        case ".wav":
            return ascii(0, "RIFF") && ascii(8, "WAVE");
        case ".caf":
            return ascii(0, "caff");
        case ".pdf":
            return head.length >= 8 && /^%PDF-[0-9]\.[0-9]$/.test(head.toString("latin1", 0, 8));
        case ".rtf":
            return ascii(0, "{\\rtf");
        default:
            if (ZIP_EXTENSIONS.has(extension)) return startsWith([0x50, 0x4b, 0x03, 0x04]);
            if (OLE_EXTENSIONS.has(extension)) return startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
            return false;
    }
}

function isValidUtf8WithoutNul(bytes: Buffer): boolean {
    if (bytes.includes(0)) return false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

/**
 * Check one staged file's name, size and content against the FP-006 allowlist. Opens the file
 * without following a final symlink and reads only what the check needs (the whole file only for
 * txt/csv, which are capped at 1 MiB). Returns its kind; throws when it does not qualify.
 */
export async function assertRestoredAttachmentFile(
    filePath: string,
    expectedSize: number
): Promise<RestoredAttachmentKind> {
    const name = path.basename(filePath);
    const kind = restoredAttachmentKindForName(name);
    if (kind === undefined) throw new Error("attachment type is not allowed");
    const extension = path.extname(name).toLowerCase();
    if (
        !Number.isSafeInteger(expectedSize) ||
        expectedSize <= 0 ||
        expectedSize > IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES
    ) {
        throw new Error("attachment size is not allowed");
    }
    const textFile = extension === ".txt" || extension === ".csv";
    if (textFile && expectedSize > IMESSAGE_RESTORED_TEXT_FILE_MAX_BYTES)
        throw new Error("text attachment is too large");
    const handle = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== expectedSize) throw new Error("attachment changed");
        const length = textFile ? expectedSize : Math.min(expectedSize, 16);
        const head = Buffer.alloc(length);
        const { bytesRead } = await handle.read(head, 0, length, 0);
        const bytes = head.subarray(0, bytesRead);
        const ok = textFile
            ? bytesRead === expectedSize && isValidUtf8WithoutNul(bytes)
            : restoredAttachmentSignatureMatches(extension, bytes);
        if (!ok) throw new Error("attachment content does not match its type");
    } finally {
        await handle.close();
    }
    return kind;
}
