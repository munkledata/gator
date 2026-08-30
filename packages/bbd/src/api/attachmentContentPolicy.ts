import fs from "node:fs";
import type { FastifyReply } from "fastify";

/**
 * Attachment responses share the authenticated UI origin. Only passive media types that the UI
 * renders are allowed inline; every other sender/database-provided MIME is treated as an opaque
 * download. `nosniff` prevents active bytes from being reinterpreted as HTML or script.
 */
const SAFE_INLINE_MIME_TYPES = new Set([
    "audio/aac",
    "audio/flac",
    "audio/mp4",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
    "audio/webm",
    "audio/x-m4a",
    "audio/x-wav",
    "image/avif",
    "image/bmp",
    "image/gif",
    "image/heic",
    "image/heif",
    "image/jpeg",
    "image/png",
    "image/tiff",
    "image/webp",
    "video/3gpp",
    "video/mp4",
    "video/quicktime",
    "video/webm"
]);

export const ATTACHMENT_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

const SIGNATURE_PREFIX_BYTES = 64;

/** Apply the content-type, disposition, and isolation headers for one successful byte response. */
export function applyAttachmentContentPolicy(
    reply: FastifyReply,
    claimedMimeType: string | null | undefined,
    fileName: string | null | undefined,
    signatureBytes: Uint8Array | null | undefined
): void {
    const mimeType = normalizeMimeType(claimedMimeType);
    const renderInline =
        mimeType !== null &&
        SAFE_INLINE_MIME_TYPES.has(mimeType) &&
        isVerifiedInlineContent(mimeType, signatureBytes);

    reply.type(renderInline ? mimeType : "application/octet-stream");
    reply.header("Content-Disposition", disposition(renderInline ? "inline" : "attachment", fileName));
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
    reply.header("Cache-Control", "private, no-store");
    reply.header("Referrer-Policy", "no-referrer");
}

/**
 * Read only the bytes needed for content verification. Passing an explicit position to `readSync`
 * leaves an already-open stream's file offset untouched, so range and full-file streaming still
 * begin at the requested byte.
 */
export function readAttachmentSignature(
    fd: number | null | undefined,
    maxBytes = SIGNATURE_PREFIX_BYTES
): Buffer | null {
    if (fd == null) return null;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
    const length = Math.min(SIGNATURE_PREFIX_BYTES, maxBytes);
    if (length === 0) return Buffer.alloc(0);
    const bytes = Buffer.allocUnsafe(length);
    try {
        const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
        return bytes.subarray(0, count);
    } catch {
        return null;
    }
}

/** Open a file briefly for signature verification without buffering the attachment body. */
export function readAttachmentSignatureFromFile(filePath: string): Buffer | null {
    let fd: number | null = null;
    try {
        fd = fs.openSync(filePath, "r");
        return readAttachmentSignature(fd);
    } catch {
        return null;
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // A failed close must not turn a safe forced download into a server error.
            }
        }
    }
}

/** True only when the claimed passive MIME agrees with a recognized binary file signature. */
export function isVerifiedInlineContent(
    mimeType: string,
    signatureBytes: Uint8Array | null | undefined
): boolean {
    if (!signatureBytes || signatureBytes.length === 0) return false;
    const bytes = signatureBytes;

    switch (mimeType) {
        case "image/png":
            return matches(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        case "image/jpeg":
            return matches(bytes, [0xff, 0xd8, 0xff]);
        case "image/gif":
            return ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a";
        case "image/webp":
            return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
        case "image/bmp":
            return ascii(bytes, 0, 2) === "BM";
        case "image/tiff":
            return (
                matches(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
                matches(bytes, [0x4d, 0x4d, 0x00, 0x2a]) ||
                matches(bytes, [0x49, 0x49, 0x2b, 0x00]) ||
                matches(bytes, [0x4d, 0x4d, 0x00, 0x2b])
            );
        case "image/avif":
            return hasIsoBrand(bytes, brand => brand === "avif" || brand === "avis");
        case "image/heic":
            return hasIsoBrand(bytes, brand => ["heic", "heix", "hevc", "hevx"].includes(brand));
        case "image/heif":
            return hasIsoBrand(bytes, brand => ["mif1", "msf1", "heic", "heix", "hevc", "hevx"].includes(brand));
        case "audio/aac":
            return ascii(bytes, 0, 4) === "ADIF" || (bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0);
        case "audio/flac":
            return ascii(bytes, 0, 4) === "fLaC";
        case "audio/mpeg":
            return ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1]! & 0xe6) === 0xe2);
        case "audio/ogg":
            return ascii(bytes, 0, 4) === "OggS";
        case "audio/wav":
        case "audio/x-wav":
            return ["RIFF", "RF64"].includes(ascii(bytes, 0, 4)) && ascii(bytes, 8, 4) === "WAVE";
        case "audio/webm":
        case "video/webm":
            return matches(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
        case "video/3gpp":
            return hasIsoBrand(bytes, brand => brand.startsWith("3gp") || brand.startsWith("3g2"));
        case "video/quicktime":
            return hasIsoBrand(bytes, brand => brand === "qt  ");
        case "audio/mp4":
        case "audio/x-m4a":
        case "video/mp4":
            return hasIsoBrand(bytes, isKnownMp4Brand);
        default:
            return false;
    }
}

function matches(bytes: Uint8Array, expected: readonly number[]): boolean {
    return expected.length <= bytes.length && expected.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    if (offset + length > bytes.length) return "";
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function hasIsoBrand(bytes: Uint8Array, accepts: (brand: string) => boolean): boolean {
    if (ascii(bytes, 4, 4) !== "ftyp") return false;
    if (accepts(ascii(bytes, 8, 4))) return true;
    // Compatible brands follow the major brand and four-byte minor version.
    for (let offset = 16; offset + 4 <= bytes.length; offset += 4) {
        if (accepts(ascii(bytes, offset, 4))) return true;
    }
    return false;
}

function isKnownMp4Brand(brand: string): boolean {
    return (
        ["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "M4A ", "M4B ", "M4P ", "qt  "].includes(
            brand
        ) ||
        brand.startsWith("3gp") ||
        brand.startsWith("3g2")
    );
}

function normalizeMimeType(value: string | null | undefined): string | null {
    if (!value) return null;
    const baseType = value.split(";", 1)[0]?.trim().toLowerCase();
    return baseType && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(baseType) ? baseType : null;
}

function disposition(kind: "inline" | "attachment", fileName: string | null | undefined): string {
    if (!fileName) return kind;
    // Preserve the routes' existing safe behavior: percent-encode quotes, CR/LF, separators, and
    // non-ASCII bytes before placing a database/sender-provided name in a quoted header value.
    return `${kind}; filename="${encodeURIComponent(fileName)}"`;
}
