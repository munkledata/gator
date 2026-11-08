import jpeg from "jpeg-js";
import { PNG } from "pngjs";

/** One decoded group icon may contain at most sixteen million pixels. */
export const GROUP_ICON_MAX_PIXELS = 16_000_000;
/** Reject an extreme single axis even when the total pixel count happens to be small. */
export const GROUP_ICON_MAX_DIMENSION = 8_192;

/**
 * jpeg-js adds up what it allocates while decoding one picture and refuses the picture once the
 * total passes its memory limit. The total grows with the pixel count, so the limit is worked out
 * from the pixel cap (see jpegMemoryLimitMb) instead of being a second number that can disagree
 * with it: a fixed 192 MiB once refused valid photos well inside the 16 MP cap as corrupt. The
 * costliest JPEG that can pass has four full-resolution channels (CMYK). Each channel takes 6 bytes
 * per pixel (4 for its coefficients, 1 for its decoded plane, 1 for its copy in the interleaved
 * output) and the RGB result 3 more: 27 in all.
 */
const JPEG_DECODE_BYTES_PER_PIXEL = 4 * 6 + 3;
/** Block padding at the picture's edges (under 5 MiB at 16 MP) and the decoder's tables. */
const JPEG_DECODE_EXTRA_MIB = 16;

const DEFAULT_GROUP_ICON_INPUT_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);

export type GroupIconImageErrorType =
    | "unsupported_group_icon_type"
    | "invalid_group_icon"
    | "group_icon_dimensions_too_large"
    | "group_icon_too_large";

export class GroupIconImageError extends Error {
    constructor(readonly type: GroupIconImageErrorType, message: string) {
        super(message);
        this.name = "GroupIconImageError";
    }
}

export interface ValidatedGroupIcon {
    readonly type: "jpeg" | "png";
    readonly extension: "jpg" | "png";
    readonly mimeType: "image/jpeg" | "image/png";
    readonly width: number;
    readonly height: number;
}

/** Injectable seam so route tests do not need to decode an image for unrelated upload behavior. */
export interface GroupIconImageValidator {
    validate(bytes: Buffer): Promise<ValidatedGroupIcon>;
}

export interface DecodingGroupIconImageValidatorOptions {
    maxInputBytes?: number;
    maxPixels?: number;
    maxDimension?: number;
    /**
     * A lower jpeg-js memory limit (MiB) for images that arrive without anyone choosing them, such as
     * link-preview pictures fetched automatically for messages. Omitted, it is worked out from
     * maxPixels so every valid JPEG within the cap decodes (see jpegMemoryLimitMb).
     */
    jpegMemoryLimitMb?: number;
}

/**
 * Strict, cross-platform group-icon validation.
 *
 * Only JPEG and 8-bit, non-interlaced PNG bytes are accepted. Dimensions (and a JPEG's channel
 * count) are read and bounded before a full decode, then the pure-JavaScript decoders prove that
 * the complete image is readable. PNG CRCs are checked and JPEG's tolerant/truncated mode is
 * disabled. Other formats (including active SVG/XML and animated GIF/APNG) never reach the
 * Messages helper.
 */
export class DecodingGroupIconImageValidator implements GroupIconImageValidator {
    readonly #maxInputBytes: number;
    readonly #maxPixels: number;
    readonly #maxDimension: number;
    readonly #jpegMemoryLimitMb: number;

    constructor(options: DecodingGroupIconImageValidatorOptions = {}) {
        this.#maxInputBytes = positiveSafeInteger(
            options.maxInputBytes ?? DEFAULT_GROUP_ICON_INPUT_BYTES,
            "maxInputBytes"
        );
        this.#maxPixels = positiveSafeInteger(options.maxPixels ?? GROUP_ICON_MAX_PIXELS, "maxPixels");
        this.#maxDimension = positiveSafeInteger(
            options.maxDimension ?? GROUP_ICON_MAX_DIMENSION,
            "maxDimension"
        );
        this.#jpegMemoryLimitMb =
            options.jpegMemoryLimitMb === undefined
                ? jpegMemoryLimitMb(this.#maxPixels)
                : positiveSafeInteger(options.jpegMemoryLimitMb, "jpegMemoryLimitMb");
    }

    async validate(bytes: Buffer): Promise<ValidatedGroupIcon> {
        if (bytes.length > this.#maxInputBytes) throw tooLargeImage(this.#maxInputBytes);

        if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
            return this.#validatePng(bytes);
        }
        if (bytes.subarray(0, JPEG_START.length).equals(JPEG_START)) {
            return this.#validateJpeg(bytes);
        }
        throw new GroupIconImageError(
            "unsupported_group_icon_type",
            "group icons must be JPEG or non-interlaced PNG images"
        );
    }

    #validatePng(bytes: Buffer): ValidatedGroupIcon {
        const dimensions = pngDimensions(bytes);
        this.#assertDimensions(dimensions.width, dimensions.height);
        if (dimensions.bitDepth !== 8 || dimensions.interlaced || pngContainsChunk(bytes, "acTL")) {
            throw new GroupIconImageError(
                "unsupported_group_icon_type",
                "animated, interlaced, or high-bit-depth PNG group icons are not supported"
            );
        }

        try {
            const decoded = PNG.sync.read(bytes, { checkCRC: true });
            this.#assertDecodedDimensions(decoded.width, decoded.height, dimensions);
        } catch (error) {
            if (error instanceof GroupIconImageError) throw error;
            throw invalidImage();
        }

        return {
            type: "png",
            extension: "png",
            mimeType: "image/png",
            width: dimensions.width,
            height: dimensions.height
        };
    }

    #validateJpeg(bytes: Buffer): ValidatedGroupIcon {
        const dimensions = jpegDimensions(bytes);
        this.#assertDimensions(dimensions.width, dimensions.height);
        // jpeg-js turns only 1 (grey), 3 (colour) or 4 (CMYK) channels into a picture, but it sets
        // aside memory for every channel a file claims before it finds that out: a 790-byte file
        // claiming 255 channels cost over 1 GiB. Any other count gets jpeg-js's answer (corrupt)
        // here, after the size check as before, without running the decoder.
        if (dimensions.channels !== 1 && dimensions.channels !== 3 && dimensions.channels !== 4) {
            throw invalidImage();
        }

        try {
            const decoded = jpeg.decode(bytes, {
                useTArray: true,
                formatAsRGBA: false,
                tolerantDecoding: false,
                maxResolutionInMP: this.#maxPixels / 1_000_000,
                maxMemoryUsageInMB: this.#jpegMemoryLimitMb
            });
            this.#assertDecodedDimensions(decoded.width, decoded.height, dimensions);
        } catch (error) {
            if (error instanceof GroupIconImageError) throw error;
            throw invalidImage();
        }

        return {
            type: "jpeg",
            extension: "jpg",
            mimeType: "image/jpeg",
            width: dimensions.width,
            height: dimensions.height
        };
    }

    #assertDimensions(width: number, height: number): void {
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
            throw invalidImage();
        }
        if (
            width > this.#maxDimension ||
            height > this.#maxDimension ||
            height > Math.floor(this.#maxPixels / width)
        ) {
            throw new GroupIconImageError(
                "group_icon_dimensions_too_large",
                `group icon dimensions exceed ${this.#maxDimension}px per side or ${this.#maxPixels} total pixels`
            );
        }
    }

    #assertDecodedDimensions(
        width: number,
        height: number,
        expected: { width: number; height: number }
    ): void {
        this.#assertDimensions(width, height);
        if (width !== expected.width || height !== expected.height) throw invalidImage();
    }
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

/**
 * The jpeg-js memory limit, in its MB (really MiB), that every supported JPEG within `maxPixels`
 * fits: 428 for the 16 MP group-photo cap. Link previews pass their own lower limit instead (see
 * urlPreviewProxy.ts). A file that asks for more is still refused, and jpeg-js checks before each
 * allocation, not after.
 */
function jpegMemoryLimitMb(maxPixels: number): number {
    return Math.ceil((maxPixels * JPEG_DECODE_BYTES_PER_PIXEL) / (1024 * 1024)) + JPEG_DECODE_EXTRA_MIB;
}

function tooLargeImage(maxInputBytes: number): GroupIconImageError {
    return new GroupIconImageError(
        "group_icon_too_large",
        `group icon exceeds the configured ${maxInputBytes}-byte size limit`
    );
}

function invalidImage(): GroupIconImageError {
    return new GroupIconImageError("invalid_group_icon", "group icon is corrupt or cannot be decoded");
}

function pngDimensions(bytes: Buffer): {
    width: number;
    height: number;
    bitDepth: number;
    interlaced: boolean;
} {
    // Signature + length + "IHDR" + the 13-byte IHDR body + CRC.
    if (
        bytes.length < 33 ||
        bytes.readUInt32BE(8) !== 13 ||
        bytes.toString("ascii", 12, 16) !== "IHDR"
    ) {
        throw invalidImage();
    }
    return {
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
        bitDepth: bytes[24]!,
        interlaced: bytes[28] === 1
    };
}

function pngContainsChunk(bytes: Buffer, wanted: string): boolean {
    let offset = PNG_SIGNATURE.length;
    while (offset + 12 <= bytes.length) {
        const length = bytes.readUInt32BE(offset);
        if (length > bytes.length - offset - 12) throw invalidImage();
        const type = bytes.toString("ascii", offset + 4, offset + 8);
        if (type === wanted) return true;
        offset += length + 12;
        if (type === "IEND") return false;
    }
    throw invalidImage();
}

const JPEG_START_OF_FRAME_MARKERS = new Set([
    0xc0,
    0xc1,
    0xc2,
    0xc3,
    0xc5,
    0xc6,
    0xc7,
    0xc9,
    0xca,
    0xcb,
    0xcd,
    0xce,
    0xcf
]);

/**
 * Parse the bounded JPEG container through its exact EOI marker. Entropy bytes remain opaque here
 * (jpeg-js decodes them later), but byte stuffing/restart markers are followed so trailing polyglot
 * content cannot hide behind an earlier EOI or a second fake terminator. Returns the frame's size and
 * channel count.
 */
function jpegDimensions(bytes: Buffer): { width: number; height: number; channels: number } {
    let offset = 2; // skip SOI
    let dimensions: { width: number; height: number; channels: number } | undefined;
    while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) throw invalidImage();
        while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
        if (offset >= bytes.length) throw invalidImage();
        const marker = bytes[offset]!;
        offset += 1;

        if (marker === 0xd9) {
            if (!dimensions || offset !== bytes.length) throw invalidImage();
            return dimensions;
        }
        // TEM is the only standalone marker valid outside entropy-coded scan data.
        if (marker === 0x01) continue;
        if (marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
            throw invalidImage();
        }
        if (offset + 2 > bytes.length) throw invalidImage();

        const segmentLength = bytes.readUInt16BE(offset);
        if (segmentLength < 2 || segmentLength > bytes.length - offset) throw invalidImage();
        if (JPEG_START_OF_FRAME_MARKERS.has(marker)) {
            if (segmentLength < 8 || dimensions) throw invalidImage();
            dimensions = {
                height: bytes.readUInt16BE(offset + 3),
                width: bytes.readUInt16BE(offset + 5),
                channels: bytes[offset + 7]!
            };
        }
        if (marker === 0xda) {
            if (!dimensions) throw invalidImage();
            offset = nextJpegMarkerOffset(bytes, offset + segmentLength);
            continue;
        }
        offset += segmentLength;
    }
    throw invalidImage();
}

function nextJpegMarkerOffset(bytes: Buffer, scanDataOffset: number): number {
    let offset = scanDataOffset;
    while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
            offset += 1;
            continue;
        }

        const markerOffset = offset;
        while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
        if (offset >= bytes.length) throw invalidImage();
        const marker = bytes[offset]!;
        offset += 1;
        if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        return markerOffset;
    }
    throw invalidImage();
}
