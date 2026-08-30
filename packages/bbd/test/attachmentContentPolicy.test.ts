import { test } from "node:test";
import assert from "node:assert/strict";
import { isVerifiedInlineContent } from "../src/api/attachmentContentPolicy";

function isoFile(majorBrand: string, ...compatibleBrands: string[]): Buffer {
    const bytes = Buffer.alloc(16 + compatibleBrands.length * 4);
    bytes.writeUInt32BE(bytes.length, 0);
    bytes.write("ftyp", 4, "ascii");
    bytes.write(majorBrand, 8, "ascii");
    bytes.writeUInt32BE(0, 12);
    compatibleBrands.forEach((brand, index) => bytes.write(brand, 16 + index * 4, "ascii"));
    return bytes;
}

test("every permitted inline MIME requires a matching passive-media signature", () => {
    const cases: Array<[string, Buffer]> = [
        ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff])],
        ["image/gif", Buffer.from("GIF89a", "ascii")],
        ["image/webp", Buffer.from("RIFF0000WEBP", "ascii")],
        ["image/bmp", Buffer.from("BM", "ascii")],
        ["image/tiff", Buffer.from([0x49, 0x49, 0x2a, 0x00])],
        ["image/avif", isoFile("avif")],
        ["image/heic", isoFile("heic")],
        ["image/heif", isoFile("mif1")],
        ["audio/aac", Buffer.from("ADIF", "ascii")],
        ["audio/flac", Buffer.from("fLaC", "ascii")],
        ["audio/mp4", isoFile("M4A ")],
        ["audio/mpeg", Buffer.from("ID3", "ascii")],
        ["audio/ogg", Buffer.from("OggS", "ascii")],
        ["audio/wav", Buffer.from("RIFF0000WAVE", "ascii")],
        ["audio/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3])],
        ["audio/x-m4a", isoFile("M4A ")],
        ["audio/x-wav", Buffer.from("RF640000WAVE", "ascii")],
        ["video/3gpp", isoFile("3gp6")],
        ["video/mp4", isoFile("isom")],
        ["video/quicktime", isoFile("qt  ")],
        ["video/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3])]
    ];

    for (const [mimeType, signature] of cases) {
        assert.equal(isVerifiedInlineContent(mimeType, signature), true, mimeType);
    }
});

test("active, missing, malformed, and MIME-confused bytes never qualify for inline rendering", () => {
    const activeHtml = Buffer.from("<!doctype html><script>globalThis.pwned = true</script>");
    const activeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');

    assert.equal(isVerifiedInlineContent("image/png", activeHtml), false);
    assert.equal(isVerifiedInlineContent("image/png", activeSvg), false);
    assert.equal(isVerifiedInlineContent("image/png", null), false);
    assert.equal(isVerifiedInlineContent("image/jpeg", Buffer.from("GIF89a")), false);
    assert.equal(isVerifiedInlineContent("image/avif", isoFile("isom")), false);
    assert.equal(isVerifiedInlineContent("text/html", activeHtml), false);
    assert.equal(isVerifiedInlineContent("image/svg+xml", activeSvg), false);
});
