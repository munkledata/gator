import { test } from "node:test";
import assert from "node:assert/strict";
import { attributedBodyText } from "../src/data/imessage/attributedBody";

// A real chat.db `attributedBody` typedstream blob from an EDITED iMessage (the `text` column was
// empty). The edited body — with a multi-byte "ë" — lives only in here.
const EDITED_BLOB = Buffer.from(
    "040B73747265616D747970656481E803840140848484124E5341747472696275746564537472696E67008484084E534F626A656374008592848484084E53537472696E67019484012B2349207468696E6B205A6FC3AB207265616C6C792077616E747320746F2073656520697486840269490122928484840C4E5344696374696F6E61727900948401690292849696265F5F6B494D4261736557726974696E67446972656374696F6E4174747269627574654E616D658692848484084E534E756D626572008484074E5356616C7565009484012A848401719DFF86928496961D5F5F6B494D4D657373616765506172744174747269627574654E616D658692849B9C9D9D00868686",
    "hex"
);

test("attributedBodyText recovers the edited text (incl. multi-byte chars)", () => {
    assert.equal(attributedBodyText(EDITED_BLOB), "I think Zoë really wants to see it");
});

test("attributedBodyText is total: null on junk/empty input", () => {
    assert.equal(attributedBodyText(null), null);
    assert.equal(attributedBodyText(undefined), null);
    assert.equal(attributedBodyText(Buffer.from("not a typedstream", "utf8")), null);
    assert.equal(attributedBodyText("a string, not a buffer" as unknown), null);
});

test("attributedBodyText returns null when the '+' marker is the final byte", () => {
    const head = Buffer.from("040B73747265616D7479706564", "hex");
    const truncated = Buffer.concat([head, Buffer.from("NSString", "latin1"), Buffer.from([0x2b])]);

    assert.equal(attributedBodyText(truncated), null);
});

// Minimal synthetic typedstream blob: `streamtyped` header, an `NSString` class name, a `+`
// (0x2B) type marker, a variable-length count, then the UTF-8 payload — enough to drive the
// decoder's length-count and payload branches without a full chat.db capture.
type LenKind = "single" | "uint16" | "uint32";
function makeBlob(payload: Buffer, lenKind: LenKind, declaredLen = payload.length): Buffer {
    const head = Buffer.from("040B73747265616D7479706564", "hex"); // 04 0B "streamtyped"
    const nsstring = Buffer.from("NSString", "latin1");
    const filler = Buffer.from([0x01, 0x94, 0x84, 0x01]); // bytes between class name and '+'
    const plus = Buffer.from([0x2b]);
    let lenBytes: Buffer;
    if (lenKind === "single") {
        lenBytes = Buffer.from([declaredLen]);
    } else if (lenKind === "uint16") {
        lenBytes = Buffer.alloc(3);
        lenBytes[0] = 0x81;
        lenBytes.writeUInt16LE(declaredLen, 1);
    } else {
        lenBytes = Buffer.alloc(5);
        lenBytes[0] = 0x82;
        lenBytes.writeUInt32LE(declaredLen, 1);
    }
    return Buffer.concat([head, nsstring, filler, plus, lenBytes, payload]);
}

test("attributedBodyText strips the U+FFFC inline-attachment placeholder", () => {
    const payload = Buffer.from("pic￼ture", "utf8"); // real text with an embedded placeholder
    assert.equal(attributedBodyText(makeBlob(payload, "single")), "picture");
});

test("attributedBodyText returns null for an attachment-only body (payload is solely U+FFFC)", () => {
    const payload = Buffer.from("￼", "utf8");
    assert.equal(attributedBodyText(makeBlob(payload, "single")), null);
});

test("attributedBodyText decodes a 0x81 uint16-LE length count", () => {
    const payload = Buffer.from("count encoded as 0x81 uint16-LE", "utf8");
    assert.equal(attributedBodyText(makeBlob(payload, "uint16")), "count encoded as 0x81 uint16-LE");
});

test("attributedBodyText decodes a 0x82 uint32-LE length count", () => {
    const payload = Buffer.from("count encoded as 0x82 uint32-LE", "utf8");
    assert.equal(attributedBodyText(makeBlob(payload, "uint32")), "count encoded as 0x82 uint32-LE");
});

test("attributedBodyText returns null when the declared length runs past the buffer end", () => {
    const payload = Buffer.from("short", "utf8");
    // Declare far more bytes than the blob actually carries.
    assert.equal(attributedBodyText(makeBlob(payload, "single", payload.length + 50)), null);
});

test("attributedBodyText returns null when NSString has no '+' marker in the scan window", () => {
    const head = Buffer.from("040B73747265616D7479706564", "hex");
    const nsstring = Buffer.from("NSString", "latin1");
    // 20 non-0x2B bytes after the class name so the 16-byte marker scan finds nothing, then a
    // stray 0x2B beyond the window to prove it's the window bound (not absence) that returns null.
    const noMarker = Buffer.concat([head, nsstring, Buffer.alloc(20, 0x41), Buffer.from([0x2b, 0x05, 0x68, 0x69])]);
    assert.equal(attributedBodyText(noMarker), null);
});
