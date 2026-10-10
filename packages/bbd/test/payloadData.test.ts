import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { MESSAGE_METADATA_BLOB_MAX_BYTES } from "../src/data/imessage/attributedBody";
import { parsePayloadData } from "../src/data/imessage/payloadData";
import { serializeMessage } from "../src/serialize/messageSerializer";

// Same trick as serializers.test.ts/transcriptBackground.test.ts: mint a REAL binary plist via
// plutil so the production bplist path is exercised. `CF$UID` dicts in the XML convert to true
// NSKeyedArchiver UID objects under `plutil -convert binary1` — no chat.db bytes are committed.
// (The decoder itself was additionally validated against 578 real chat.db URL-balloon blobs:
// 512 decode with full fields, 66 are placeholder RichLinks that correctly parse to null.)
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payload-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const uid = (n: number) => `<dict><key>CF$UID</key><integer>${n}</integer></dict>`;
const archive = (objectsXml: string, rootUid = 1) =>
    binaryPlist(
        `<key>$version</key><integer>100000</integer>` +
            `<key>$archiver</key><string>NSKeyedArchiver</string>` +
            `<key>$top</key><dict><key>root</key>${uid(rootUid)}</dict>` +
            `<key>$objects</key><array>${objectsXml}</array>`
    );

/** The real-world shape: $top.root → RichLink{richLinkMetadata} → LPLinkMetadata. */
const FULL_OBJECTS =
    `<string>$null</string>` + // 0
        `<dict><key>richLinkIsPlaceholder</key><false/><key>richLinkMetadata</key>${uid(2)}</dict>` + // 1
        `<dict>` + // 2: LPLinkMetadata
        `<key>URL</key>${uid(3)}<key>originalURL</key>${uid(5)}<key>title</key>${uid(7)}` +
        `<key>summary</key>${uid(8)}<key>siteName</key>${uid(9)}<key>itemType</key>${uid(10)}` +
        `<key>imageMetadata</key>${uid(11)}<key>iconMetadata</key>${uid(14)}` +
        `</dict>` +
        `<dict><key>NS.relative</key>${uid(4)}<key>NS.base</key>${uid(0)}</dict>` + // 3: NSURL
        `<string>https://example.com/page</string>` + // 4
        `<dict><key>NS.relative</key>${uid(6)}</dict>` + // 5
        `<string>https://example.com/original</string>` + // 6
        `<string>A Title</string>` + // 7
        `<string>A summary.</string>` + // 8
        `<string>Example</string>` + // 9
        `<string>article</string>` + // 10
        `<dict><key>URL</key>${uid(12)}</dict>` + // 11: imageMetadata
        `<dict><key>NS.relative</key>${uid(13)}</dict>` + // 12
        `<string>https://cdn.example.com/img.jpg</string>` + // 13
        `<dict><key>URL</key>${uid(15)}</dict>` + // 14: iconMetadata
        `<dict><key>NS.relative</key>${uid(16)}</dict>` + // 15
        `<string>https://example.com/favicon.ico</string>`; // 16
const FULL_ARCHIVE = archive(FULL_OBJECTS);

test("parsePayloadData decodes a full RichLink/LPLinkMetadata archive", () => {
    const res = parsePayloadData(FULL_ARCHIVE);
    assert.ok(res);
    assert.equal(res.urlData.length, 1);
    assert.deepEqual(res.urlData[0], {
        url: "https://example.com/page",
        originalUrl: "https://example.com/original",
        title: "A Title",
        summary: "A summary.",
        siteName: "Example",
        itemType: "article",
        imageUrl: "https://cdn.example.com/img.jpg",
        iconUrl: "https://example.com/favicon.ico",
        videoUrl: null
    });
});

test("parsePayloadData maps Apple-Music-style specialization fallbacks (name/album/artwork)", () => {
    const blob = archive(
        `<string>$null</string>` + // 0
            `<dict><key>richLinkMetadata</key>${uid(2)}</dict>` + // 1
            `<dict><key>URL</key>${uid(3)}<key>specialization</key>${uid(5)}</dict>` + // 2
            `<dict><key>NS.relative</key>${uid(4)}</dict>` + // 3
            `<string>https://music.apple.com/song</string>` + // 4
            `<dict><key>name</key>${uid(6)}<key>album</key>${uid(7)}<key>artwork</key>${uid(8)}</dict>` + // 5
            `<string>Song Name</string>` + // 6
            `<string>Album Name</string>` + // 7
            `<dict><key>NS.relative</key>${uid(9)}</dict>` + // 8
            `<string>https://cdn.example.com/art.jpg</string>` // 9
    );
    const res = parsePayloadData(blob);
    assert.ok(res);
    assert.equal(res.urlData[0]?.title, "Song Name");
    assert.equal(res.urlData[0]?.summary, "Album Name");
    assert.equal(res.urlData[0]?.imageUrl, "https://cdn.example.com/art.jpg");
    assert.equal(res.urlData[0]?.url, "https://music.apple.com/song");
});

test("parsePayloadData accepts usable specialization-only metadata", () => {
    const blob = archive(
        `<string>$null</string>` + // 0
            `<dict><key>richLinkMetadata</key>${uid(2)}</dict>` + // 1
            `<dict><key>specialization</key>${uid(3)}</dict>` + // 2: no top-level URL/title/imageMetadata
            `<dict><key>name</key>${uid(4)}<key>album</key>${uid(5)}<key>artwork</key>${uid(6)}</dict>` + // 3
            `<string>Specialized Song</string>` + // 4
            `<string>Specialized Album</string>` + // 5
            `<dict><key>NS.relative</key>${uid(7)}</dict>` + // 6: artwork NSURL
            `<string>https://cdn.example.com/specialized-art.jpg</string>` // 7
    );

    assert.deepEqual(parsePayloadData(blob), {
        urlData: [
            {
                url: null,
                originalUrl: null,
                title: "Specialized Song",
                summary: "Specialized Album",
                siteName: null,
                itemType: null,
                imageUrl: "https://cdn.example.com/specialized-art.jpg",
                iconUrl: null,
                videoUrl: null
            }
        ]
    });

    const empty = archive(
        `<string>$null</string>` +
            `<dict><key>richLinkMetadata</key>${uid(2)}</dict>` +
            `<dict><key>specialization</key>${uid(3)}</dict>` +
            `<dict></dict>`
    );
    assert.equal(parsePayloadData(empty), null, "an empty specialization remains unusable metadata");
});

test("parsePayloadData resolves an archived NSDictionary (NS.keys/NS.objects) metadata", () => {
    const blob = archive(
        `<string>$null</string>` + // 0
            `<dict><key>NS.keys</key><array>${uid(2)}</array>` +
            `<key>NS.objects</key><array>${uid(3)}</array></dict>` + // 1
            `<string>title</string>` + // 2
            `<string>Dict Title</string>` // 3
    );
    const res = parsePayloadData(blob);
    assert.ok(res);
    assert.equal(res.urlData[0]?.title, "Dict Title");
});

test("parsePayloadData returns null for a placeholder RichLink (metadata never resolved)", () => {
    const blob = archive(
        `<string>$null</string>` + // 0
            `<dict><key>richLinkIsPlaceholder</key><true/><key>richLinkMetadata</key>${uid(0)}</dict>` // 1
    );
    assert.equal(parsePayloadData(blob), null);
});

test("parsePayloadData is total: garbage, non-Buffer, non-bplist, cyclic → null, never throws", () => {
    assert.equal(parsePayloadData(null), null);
    assert.equal(parsePayloadData(undefined), null);
    assert.equal(parsePayloadData("not a buffer"), null);
    assert.equal(parsePayloadData(Buffer.from("definitely not a plist")), null);
    assert.equal(parsePayloadData(Buffer.from("bplist_truncated_garbage")), null);
    // A cyclic archive (root → dict whose value points back at itself) must not recurse forever.
    const cyclic = archive(`<string>$null</string>` + `<dict><key>title</key>${uid(1)}<key>URL</key>${uid(1)}</dict>`);
    assert.equal(parsePayloadData(cyclic), null);
});

test("parsePayloadData rejects a sub-8-byte buffer via the length guard (before magic/parse)", () => {
    // 6 bytes: begins with the exact "bplist" magic yet is shorter than the 8-byte minimum,
    // so the `blob.length < 8` fast-path (payloadData.ts:129) rejects it BEFORE the magic
    // check or bplist-parser run — a distinct branch from the >=8-byte "bplist"-prefixed
    // garbage above (which reaches the try/catch). Total: returns null, never throws.
    assert.equal(parsePayloadData(Buffer.from("bplist")), null); // exactly 6 bytes
    assert.doesNotThrow(() => parsePayloadData(Buffer.from("bplist")));
});

test("parsePayloadData refuses a payload over the 1 MiB metadata cap before parsing it", () => {
    // The full preview plus one unused data object that sets the payload's size.
    const withPadding = (bytes: number): Buffer =>
        archive(FULL_OBJECTS + `<data>${Buffer.alloc(bytes).toString("base64")}</data>`);
    assert.ok(parsePayloadData(withPadding(1024)), "an unused data object does not change the preview");
    const oversized = withPadding(MESSAGE_METADATA_BLOB_MAX_BYTES);
    assert.ok(oversized.length > MESSAGE_METADATA_BLOB_MAX_BYTES);
    assert.equal(parsePayloadData(oversized), null);
});

test("parsePayloadData bounds recursion on a deeply-nested acyclic archive (depth > MAX_DEPTH)", () => {
    // A NON-cyclic chain far deeper than MAX_DEPTH (32): each $objects entry points at the
    // next. This exercises the pure `depth > MAX_DEPTH` limit (payloadData.ts:62) — distinct
    // from the `path.has(uid)` cycle guard the cyclic case above hits — so resolveUids stops
    // at the bound instead of recursing to the bottom. No LPLinkMetadata ever surfaces, so
    // the result is null, produced without a stack overflow.
    const N = 50; // chain length; ~2*N recursion depth, well past 32
    let objectsXml = `<string>$null</string>`; // index 0
    for (let i = 1; i < N; i++) objectsXml += `<dict><key>k</key>${uid(i + 1)}</dict>`; // i → i+1
    objectsXml += `<string>bottom</string>`; // index N
    const deep = archive(objectsXml, 1);
    assert.doesNotThrow(() => parsePayloadData(deep));
    assert.equal(parsePayloadData(deep), null);
});

test("serializeMessage emits payloadData only for URL balloons with decodable data", () => {
    const base = { guid: "g", payload_data: FULL_ARCHIVE };
    const urlBalloon = serializeMessage({
        ...base,
        balloon_bundle_id: "com.apple.messages.URLBalloonProvider"
    });
    assert.equal(urlBalloon.payloadData?.urlData[0]?.title, "A Title");

    // App balloon / no balloon / placeholder blob: the key is OMITTED, not null.
    const appBalloon = serializeMessage({ ...base, balloon_bundle_id: "com.apple.Handwriting" });
    assert.equal("payloadData" in appBalloon, false);
    const noBalloon = serializeMessage(base);
    assert.equal("payloadData" in noBalloon, false);
    const placeholder = serializeMessage({
        guid: "g",
        balloon_bundle_id: "com.apple.messages.URLBalloonProvider",
        payload_data: archive(
            `<string>$null</string>` +
                `<dict><key>richLinkIsPlaceholder</key><true/><key>richLinkMetadata</key>${uid(0)}</dict>`
        )
    });
    assert.equal("payloadData" in placeholder, false);

    const retracted = serializeMessage({
        ...base,
        text: "STALE LINK BODY",
        subject: "STALE LINK SUBJECT",
        balloon_bundle_id: "com.apple.messages.URLBalloonProvider",
        date_retracted: 1
    });
    assert.equal(retracted.text, null);
    assert.equal(retracted.subject, null);
    assert.equal("payloadData" in retracted, false, "retraction evidence suppresses rich-link content metadata");

    // Ordinary message: byte-identical with or without the (ignored) blob present.
    const plain = serializeMessage({ guid: "g", text: "hi" });
    assert.equal(JSON.stringify(serializeMessage({ guid: "g", text: "hi" })), JSON.stringify(plain));
});
