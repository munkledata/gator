import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";

/**
 * Plain gray test pictures for the real sips tests, built at run time so no image file is
 * committed, plus a check that a conversion really holds those gray pixels.
 */

/** The red, green and blue value of every pixel in {@link grayPng}. */
const GRAY = 0x80;

/** A width x height RGB PNG whose pixels are all mid-gray. */
export function grayPng(width = 64, height = 48): Buffer {
    const chunk = (type: string, data: Buffer): Buffer => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bits per channel
    header[9] = 2; // RGB
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, GRAY)]); // filter byte, then pixels
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", zlib.deflateSync(Buffer.concat(Array<Buffer>(height).fill(row)))),
        chunk("IEND", Buffer.alloc(0))
    ]);
}

/**
 * Write a 64x48 gray HEIC to `heicPath`, converted from {@link grayPng} with plain sips as test
 * setup. Returns false when this Mac cannot encode HEIC.
 */
export function writeGrayHeic(heicPath: string): boolean {
    const pngPath = `${heicPath}.source.png`;
    try {
        fs.writeFileSync(pngPath, grayPng());
        execFileSync("/usr/bin/sips", ["-s", "format", "heic", pngPath, "--out", heicPath], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    } finally {
        fs.rmSync(pngPath, { force: true });
    }
}

/**
 * Assert that `file` is a real width x height gray picture. Plain sips (test setup, outside any
 * sandbox) converts it to an uncompressed BMP and the middle pixel is checked, so a conversion that
 * wrote no picture data fails here, and so does an all-black one.
 */
export function assertGrayPicture(file: string, width: number, height: number): void {
    const bmpPath = `${file}.check.bmp`;
    try {
        try {
            execFileSync("/usr/bin/sips", ["-s", "format", "bmp", file, "--out", bmpPath], { stdio: "ignore" });
        } catch {
            assert.fail(`${file} holds no picture that sips can decode`);
        }
        const bmp = fs.readFileSync(bmpPath);
        assert.deepEqual([bmp.readInt32LE(18), Math.abs(bmp.readInt32LE(22))], [width, height], `size of ${file}`);
        const pixelsStart = bmp.readUInt32LE(10);
        const bytesPerPixel = bmp.readUInt16LE(28) / 8;
        const rowBytes = Math.ceil((width * bytesPerPixel) / 4) * 4; // BMP rows are padded to 4 bytes
        const middle = pixelsStart + Math.floor(height / 2) * rowBytes + Math.floor(width / 2) * bytesPerPixel;
        const middlePixel = [...bmp.subarray(middle, middle + 3)];
        assert.ok(
            middlePixel.every(value => Math.abs(value - GRAY) <= 8),
            `middle pixel of ${file} is ${middlePixel.join(",")}, not gray`
        );
    } finally {
        fs.rmSync(bmpPath, { force: true });
    }
}
