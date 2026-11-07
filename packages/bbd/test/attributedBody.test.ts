import { test } from "node:test";
import assert from "node:assert/strict";
import { NSAttributedString, Unarchiver } from "@parseaple/typedstream";
import { MessageAttributedBodySchema } from "@bluebubbles/admin-contract";
import {
    MESSAGE_ATTRIBUTED_BODY_MAX_RUNS,
    MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES,
    MESSAGE_ATTRIBUTED_BODY_MENTION_KEY,
    MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS
} from "@bluebubbles/protocol";
import {
    attributedBodyText,
    decodeAttributedBodyFormatting,
    decodeAttributedBodyTopology,
    hasTypedstreamMagic,
    MESSAGE_METADATA_BLOB_MAX_BYTES
} from "../src/data/imessage/attributedBody";
import { serializeMessage } from "../src/serialize/messageSerializer";

// 04 0B "streamtyped", then the system version (1000) — the bytes every chat.db attributedBody starts with.
const TYPEDSTREAM_HEADER = Buffer.from("040B73747265616D747970656481E803", "hex");

// Synthetic Foundation NSArchiver fixture: four styles over `A😀bold`, then a zero-valued style
// and a plain tail. Unknown, mention, and attachment attributes are deliberately present to prove
// their values do not cross the wire (a mention crosses as presence only, never its handle). No
// fixture was copied from a real user's conversation.
const FORMATTED_BLOB = Buffer.from(
    "BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBKxNB8J+YgGJvbGQgcGxhaW4gZW5khoQCaUkBB5KEhIQMTlNEaWN0aW9uYXJ5AJWEAWkIkoSYmCNfX2tJTVRleHRTdHJpa2V0aHJvdWdoQXR0cmlidXRlTmFtZYaShISECE5TTnVtYmVyAISEB05TVmFsdWUAlYQBKoSEAXGfAYaShJiYHF9fa0lNTWVudGlvbkNvbmZpcm1lZE1lbnRpb26GkoSYmA9QUklWQVRFX01FTlRJT06GkoSYmAx1bmtub3duLXBhdGiGkoSYmBgvcHJpdmF0ZS9hdHRhY2htZW50L2ZpbGWGkoSYmBxfX2tJTVRleHRJdGFsaWNBdHRyaWJ1dGVOYW1lhpKckoSYmCJfX2tJTUZpbGVUcmFuc2ZlckdVSURBdHRyaWJ1dGVOYW1lhpKEmJgXUFJJVkFURV9BVFRBQ0hNRU5UX0dVSUSGkoSYmBpfX2tJTVRleHRCb2xkQXR0cmlidXRlTmFtZYaSnJKEmJgdX19rSU1NZXNzYWdlUGFydEF0dHJpYnV0ZU5hbWWGkoSdnp+fAIaShJiYH19fa0lNVGV4dFVuZGVybGluZUF0dHJpYnV0ZU5hbWWGkpyGmQIGkoSamwGSp5KphpkDBJKEmpsAhoY=",
    "base64"
);

test("four-style attributed body survives serialization using bounded client runs and drops unknown attributes", () => {
    const projected = decodeAttributedBodyFormatting(FORMATTED_BLOB);
    assert.deepEqual(projected, [
        {
            string: "A😀bold plain end",
            runs: [
                {
                    range: [0, 7],
                    attributes: {
                        ...Object.fromEntries(MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS.map(key => [key, 1])),
                        [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: 1
                    }
                },
                { range: [7, 6], attributes: {} },
                { range: [13, 4], attributes: {} }
            ]
        }
    ]);
    assert.deepEqual(MessageAttributedBodySchema.parse(projected), projected);
    const message = serializeMessage({ guid: "formatted", text: "A😀bold plain end", attributedBody: FORMATTED_BLOB });
    assert.deepEqual(message.attributedBody, projected);
    assert.doesNotMatch(JSON.stringify(message.attributedBody), /PRIVATE_|unknown-path|\/private\/attachment/);
    // The mention's handle never leaves the server in any field, only the fact of the mention.
    assert.doesNotMatch(JSON.stringify(message), /PRIVATE_MENTION/);
});

// Synthetic mention-only fixture, archived with Foundation's NSArchiver from made-up text:
// "Hi Sam, lunch?" with a confirmed mention of "sam@example.com" over "Sam", and no styles.
const MENTION_ONLY_BLOB = Buffer.from(
    "BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBKw5IaSBTYW0sIGx1bmNoP4aEAmlJAQOShISEDE5TRGljdGlvbmFyeQCVhAFpAZKEmJgdX19rSU1NZXNzYWdlUGFydEF0dHJpYnV0ZU5hbWWGkoSEhAhOU051bWJlcgCEhAdOU1ZhbHVlAJWEASqEhAFxnwCGhpkCA5KEmpsCkoSYmBxfX2tJTU1lbnRpb25Db25maXJtZWRNZW50aW9uhpKEmJgPc2FtQGV4YW1wbGUuY29thpKbkpyGmQEIhg==",
    "base64"
);

test("a confirmed mention crosses the wire as presence only, even with no other formatting", () => {
    const projected = decodeAttributedBodyFormatting(MENTION_ONLY_BLOB);
    assert.deepEqual(projected, [
        {
            string: "Hi Sam, lunch?",
            runs: [
                { range: [0, 3], attributes: {} },
                { range: [3, 3], attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: 1 } },
                { range: [6, 8], attributes: {} }
            ]
        }
    ]);
    assert.deepEqual(MessageAttributedBodySchema.parse(projected), projected);
    const message = serializeMessage({ guid: "mention", text: "Hi Sam, lunch?", attributedBody: MENTION_ONLY_BLOB });
    assert.deepEqual(message.attributedBody, projected);
    assert.doesNotMatch(JSON.stringify(message), /sam@example\.com/);
});

test("a mention needs a non-empty handle, and the wire refuses anything but presence", t => {
    let body = new NSAttributedString("Hi Sam", [
        { range: [0, 6], attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: "" } }
    ]);
    t.mock.method(Unarchiver.prototype, "decodeAll", () => [body]);
    // A real header so the blob reaches the decoder, whose output the mock above supplies.
    const blob = Buffer.concat([TYPEDSTREAM_HEADER, Buffer.from(MESSAGE_ATTRIBUTED_BODY_MENTION_KEY)]);
    assert.equal(decodeAttributedBodyFormatting(blob), null);
    body = new NSAttributedString("Hi Sam", [
        { range: [0, 6], attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: "sam@example.com" } }
    ]);
    assert.deepEqual(decodeAttributedBodyFormatting(blob), [
        { string: "Hi Sam", runs: [{ range: [0, 6], attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: 1 } }] }
    ]);
    // A valid bold run keeps the body formatted, so only the mention's own rule can refuse it.
    for (const value of ["sam@example.com", true, 0, 2]) {
        assert.equal(
            MessageAttributedBodySchema.safeParse([
                {
                    string: "Hi Sam",
                    runs: [
                        {
                            range: [0, 6],
                            attributes: { __kIMTextBoldAttributeName: 1, [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: value }
                        }
                    ]
                }
            ]).success,
            false,
            String(value)
        );
    }
});

test("a mention and bold on neighbouring runs each land on their own runs", t => {
    // "Hi @Sam bold": plain, then a bold mention, then bold alone.
    const body = new NSAttributedString("Hi @Sam bold", [
        { range: [0, 3], attributes: {} },
        {
            range: [3, 4],
            attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: "sam@example.com", __kIMTextBoldAttributeName: 1 }
        },
        { range: [7, 5], attributes: { __kIMTextBoldAttributeName: 1 } }
    ]);
    t.mock.method(Unarchiver.prototype, "decodeAll", () => [body]);
    // A real header so the blob reaches the decoder, whose output the mock above supplies.
    const projected = decodeAttributedBodyFormatting(
        Buffer.concat([TYPEDSTREAM_HEADER, Buffer.from(MESSAGE_ATTRIBUTED_BODY_MENTION_KEY)])
    );
    assert.deepEqual(projected, [
        {
            string: "Hi @Sam bold",
            runs: [
                { range: [0, 3], attributes: {} },
                {
                    range: [3, 4],
                    attributes: { __kIMTextBoldAttributeName: 1, [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: 1 }
                },
                { range: [7, 5], attributes: { __kIMTextBoldAttributeName: 1 } }
            ]
        }
    ]);
    assert.deepEqual(MessageAttributedBodySchema.parse(projected), projected);
    assert.doesNotMatch(JSON.stringify(projected), /sam@example\.com/);
});

test("only a non-empty string marks a mention; any other value is not one", t => {
    let value: unknown;
    t.mock.method(Unarchiver.prototype, "decodeAll", () => [
        new NSAttributedString("Hi Sam", [
            { range: [0, 6], attributes: { [MESSAGE_ATTRIBUTED_BODY_MENTION_KEY]: value } }
        ])
    ]);
    // A real header so the blob reaches the decoder, whose output the mock above supplies.
    const blob = Buffer.concat([TYPEDSTREAM_HEADER, Buffer.from(MESSAGE_ATTRIBUTED_BODY_MENTION_KEY)]);
    for (value of [1, true, {}, ["sam@example.com"], null]) {
        assert.equal(decodeAttributedBodyFormatting(blob), null, JSON.stringify(value));
    }
});

test("a body with neither a style key nor the mention key is never decoded", t => {
    const decodeAll = t.mock.method(Unarchiver.prototype, "decodeAll");
    // A valid header, so only the key pre-check can keep this plain body from the decoder.
    const blob = Buffer.concat([TYPEDSTREAM_HEADER, Buffer.from("__kIMMessagePartAttributeName plain text")]);
    assert.equal(decodeAttributedBodyFormatting(blob), null);
    assert.equal(decodeAll.mock.callCount(), 0, "the typedstream decoder never ran");
});

test("formatted body is omitted for plain, malformed, oversized, and retraction-evidenced messages", () => {
    assert.equal(decodeAttributedBodyFormatting(EDITED_BLOB), null);
    assert.equal(decodeAttributedBodyFormatting(Buffer.from(MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS[0])), null);
    assert.equal(decodeAttributedBodyFormatting(Buffer.alloc(MESSAGE_METADATA_BLOB_MAX_BYTES + 1)), null);
    for (const row of [
        { text: "plain" },
        { attributedBody: EDITED_BLOB },
        { attributedBody: FORMATTED_BLOB, date_retracted: 1 },
        {
            attributedBody: FORMATTED_BLOB,
            message_summary_info: Buffer.from(
                "YnBsaXN0MDDRAQJScnChAxAACAsOEAAAAAAAAAEBAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAS",
                "base64"
            )
        },
        { attributedBody: FORMATTED_BLOB, message_summary_info: Buffer.from("ambiguous summary") }
    ]) {
        assert.equal("attributedBody" in serializeMessage({ guid: "g", ...row }), false);
    }
});

test("formatted projection rejects unsafe ranges and decoded limits, and removes inline placeholders", t => {
    const attributes = { __kIMTextBoldAttributeName: 1 };
    let body = new NSAttributedString("A😀B", [{ range: [0, 4], attributes }]);
    t.mock.method(Unarchiver.prototype, "decodeAll", () => [body]);
    // A real header so the blob reaches the decoder, whose output the mock above supplies.
    const blob = Buffer.concat([TYPEDSTREAM_HEADER, Buffer.from(MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS[0])]);
    for (const ranges of [
        [
            [0, 2],
            [2, 2]
        ], // Splits the emoji's surrogate pair.
        [
            [0, 1],
            [2, 2]
        ], // Gap.
        [
            [0, 3],
            [2, 2]
        ], // Overlap.
        [[0, 5]],
        [[0, 0]],
        [[0, 3]],
        [[0, 1.5]]
    ]) {
        body = new NSAttributedString(
            "A😀B",
            ranges.map(range => ({ range, attributes }))
        );
        assert.equal(decodeAttributedBodyFormatting(blob), null);
        assert.equal(
            MessageAttributedBodySchema.safeParse([
                { string: "A😀B", runs: ranges.map(range => ({ range, attributes })) }
            ]).success,
            false
        );
    }
    body = new NSAttributedString("😀".repeat(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES / 4 + 1), [
        { range: [0, MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES / 2 + 2], attributes }
    ]);
    assert.equal(decodeAttributedBodyFormatting(blob), null);
    body = new NSAttributedString(
        "a".repeat(MESSAGE_ATTRIBUTED_BODY_MAX_RUNS + 1),
        Array.from({ length: MESSAGE_ATTRIBUTED_BODY_MAX_RUNS + 1 }, (_, index) => ({ range: [index, 1], attributes }))
    );
    assert.equal(decodeAttributedBodyFormatting(blob), null);
    body = new NSAttributedString("a\uFFFCb", [
        { range: [0, 1], attributes },
        { range: [1, 1], attributes: { __kIMFileTransferGUIDAttributeName: "never-emitted" } },
        { range: [2, 1], attributes: {} }
    ]);
    const projected = decodeAttributedBodyFormatting(blob);
    assert.deepEqual(projected, [
        {
            string: "ab",
            runs: [
                { range: [0, 1], attributes },
                { range: [1, 1], attributes: {} }
            ]
        }
    ]);
    assert.deepEqual(MessageAttributedBodySchema.parse(projected), projected);
});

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

// ── Robustness (E1): the header gate and the decoder step budget ────────────────────────────────

test("every decoder refuses a blob without the streamtyped header before any decoding happens", t => {
    const decodeAll = t.mock.method(Unarchiver.prototype, "decodeAll");
    const styleKey = Buffer.from(MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS[0]);
    const notTypedstream = [
        Buffer.concat([Buffer.from("bplist00"), styleKey, Buffer.from("NSString\x01\x94\x84\x01+\x05hello", "latin1")]),
        // The header is present but not at the start (the old text decoder accepted this).
        Buffer.concat([Buffer.alloc(2), makeBlob(Buffer.from("hello"), "single"), styleKey]),
        // An old NeXTSTEP stream version byte in front of an otherwise valid archive.
        Buffer.concat([Buffer.from([0x03]), FORMATTED_BLOB.subarray(1)]),
        Buffer.from("040B73747265616D7479706564", "hex") // the magic alone, nothing after it
    ];
    for (const blob of notTypedstream) {
        assert.equal(decodeAttributedBodyFormatting(blob), null);
        assert.equal(decodeAttributedBodyTopology(blob), null);
        assert.equal(attributedBodyText(blob), null);
    }
    assert.equal(decodeAll.mock.callCount(), 0, "the typedstream decoder never ran");
    assert.equal(hasTypedstreamMagic(FORMATTED_BLOB), true);
    assert.equal(hasTypedstreamMagic(EDITED_BLOB), true);
});

test("a blob that declares an absurd array length is refused before the decoder loops or allocates", () => {
    // Header, then one top-level typed value whose type encoding (a new shared string: 0x84, length,
    // bytes) is a C array of 4,294,967,295 unknown-typed ("!") elements. Each element costs zero
    // bytes, so an unbounded decoder spins through billions of iterations, growing an array that
    // large, on these 60-odd bytes (measured: the plain library passes 2,000,000 steps in ~300 ms).
    const encoding = Buffer.from("[4294967295!]", "latin1");
    const absurd = Buffer.concat([
        TYPEDSTREAM_HEADER,
        Buffer.from([0x84, encoding.length]),
        encoding,
        Buffer.from(MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS[0])
    ]);
    const startedAt = performance.now();
    assert.equal(decodeAttributedBodyFormatting(absurd), null);
    assert.equal(decodeAttributedBodyTopology(absurd), null);
    assert.ok(performance.now() - startedAt < 2_000, "refused by the step budget, not after billions of steps");
});

test("attributedBodyText refuses an oversized blob and an absurd declared text length before slicing", () => {
    const payload = Buffer.from("short", "utf8");
    assert.equal(attributedBodyText(makeBlob(payload, "uint32", 0xffff_ffff)), null);
    const oversized = Buffer.concat([makeBlob(payload, "single"), Buffer.alloc(MESSAGE_METADATA_BLOB_MAX_BYTES)]);
    assert.equal(attributedBodyText(oversized), null);
});
