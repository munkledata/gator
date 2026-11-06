import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES,
    parseMessageSummaryInfo,
    parseMessageSummaryMetadata
} from "../src/data/imessage/messageSummaryInfo";
import { attributedBodyText } from "../src/data/imessage/attributedBody";
import { appleDateToUnixMs } from "../src/data/imessage/appleConstants";
import { serializeMessage } from "../src/serialize/messageSerializer";

// ---------------------------------------------------------------------------
// Fixtures are ALL synthetic — no real chat.db bytes are committed. A minimal but
// faithful Apple `typedstream` NSString (the exact shape of a real `ec[i].t` revision
// blob) is minted with innocuous text, then embedded as <data> in a binary plist minted
// via /usr/bin/plutil (the transcriptBackground.test.ts pattern), so the positive path
// exercises the same bplist-parser + attributedBodyText code that runs on live data.
// ---------------------------------------------------------------------------

/** 04 0B "streamtyped" header + NSString class name + '+' (0x2B) marker + length byte + UTF-8 bytes. */
function typedStreamString(text: string): Buffer {
    const body = Buffer.from(text, "utf8");
    const encodedLength =
        body.length < 0x80
            ? Buffer.from([body.length])
            : body.length <= 0xffff
              ? (() => {
                    const value = Buffer.alloc(3);
                    value[0] = 0x81;
                    value.writeUInt16LE(body.length, 1);
                    return value;
                })()
              : (() => {
                    const value = Buffer.alloc(5);
                    value[0] = 0x82;
                    value.writeUInt32LE(body.length, 1);
                    return value;
                })();
    return Buffer.concat([
        Buffer.from([0x04, 0x0b]), // stream version 4, signature length 11: the bytes every real blob starts with
        Buffer.from("streamtyped", "latin1"),
        Buffer.from("NSString", "latin1"),
        Buffer.from([0x2b]),
        encodedLength,
        body
    ]);
}

function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msi-"));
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

const dataXml = (b: Buffer): string => `<data>${b.toString("base64")}</data>`;
const revXml = (t: Buffer, d: number): string => `<dict><key>t</key>${dataXml(t)}<key>d</key><real>${d}</real></dict>`;
const ecEntryXml = (part: string | number, revs: string): string => `<key>${part}</key><array>${revs}</array>`;
const ecXml = (part: string | number, revs: string): string => `<key>ec</key><dict>${ecEntryXml(part, revs)}</dict>`;

// Cocoa/Apple SECONDS since 2001 — the real unit of `ec[i].d`, verified against this Mac's
// chat.db (the last revision's `d` lands on `date_edited`, the first on the original `date`).
const D_ORIGINAL = 748222327.9975307;
const D_EDIT = 748222550.3643124;

test("the synthetic typedstream fixture is a genuine typedstream (round-trips through the real decoder)", () => {
    // Guards the fixture itself: if this breaks, the parser tests below prove nothing.
    assert.equal(attributedBodyText(typedStreamString("test one")), "test one");
    assert.equal(attributedBodyText(typedStreamString("café ☕")), "café ☕"); // multi-byte survives
});

test("parseMessageSummaryInfo: an edit compendium → ordered revisions with Unix-ms dates + decoded text", () => {
    const blob = binaryPlist(
        ecXml(0, revXml(typedStreamString("test one"), D_ORIGINAL) + revXml(typedStreamString("test two"), D_EDIT)) +
            // an otr entry (opaque part-range info) is present on every real blob — must be ignored.
            `<key>otr</key><dict><key>0</key><dict><key>lo</key><integer>0</integer><key>le</key><integer>8</integer></dict></dict>`
    );
    assert.deepEqual(parseMessageSummaryInfo(blob), {
        editedParts: {
            0: [
                { date: appleDateToUnixMs(D_ORIGINAL, "seconds"), text: "test one" },
                { date: appleDateToUnixMs(D_EDIT, "seconds"), text: "test two" }
            ]
        }
    });
});

test("parseMessageSummaryInfo: `d` is scaled as Cocoa SECONDS (not nanoseconds)", () => {
    const blob = binaryPlist(ecXml(0, revXml(typedStreamString("hi"), D_EDIT)));
    const date = parseMessageSummaryInfo(blob)!.editedParts![0]![0]!.date!;
    // Seconds-scaled → mid-2024. A nanosecond misread would land in the year 2001.
    assert.equal(date, appleDateToUnixMs(D_EDIT, "seconds"));
    assert.ok(
        date > Date.UTC(2024, 0, 1) && date < Date.UTC(2025, 0, 1),
        `expected 2024, got ${new Date(date).toISOString()}`
    );
});

test("parseMessageSummaryInfo: retracted (unsent) parts → retractedParts, editedParts omitted", () => {
    // Models the real pure-unsend rows: `rp` present, no `ec`.
    const blob = binaryPlist(`<key>rp</key><array><integer>0</integer><integer>2</integer></array>`);
    const parsed = parseMessageSummaryInfo(blob)!;
    assert.deepEqual(parsed.retractedParts, [0, 2]);
    assert.equal("editedParts" in parsed, false);
});

test("parseMessageSummaryInfo: rp keeps only safe nonnegative integer part indexes", () => {
    // Strings, floats, negative indexes, and integers outside JavaScript's safe range are not
    // valid part indexes. The valid entries stay in their original order.
    const blob = binaryPlist(
        `<key>rp</key><array>` +
            `<integer>0</integer><string>x</string><real>2.5</real><integer>-1</integer>` +
            `<real>9007199254740992</real><integer>3</integer>` +
            `</array>`
    );
    const parsed = parseMessageSummaryInfo(blob)!;
    assert.deepEqual(parsed.retractedParts, [0, 3]);
    assert.equal("editedParts" in parsed, false);
    assert.equal(parseMessageSummaryMetadata(blob)?.retractedPartIndexesComplete, false);
});

test("parseMessageSummaryInfo: rp is sorted/deduplicated and never truncates an over-bound set", () => {
    const bounded = binaryPlist(
        `<key>rp</key><array><integer>7</integer><integer>2</integer><integer>7</integer><integer>0</integer></array>`
    );
    const boundedMetadata = parseMessageSummaryMetadata(bounded)!;
    assert.deepEqual(boundedMetadata.messageSummaryInfo, { retractedParts: [0, 2, 7] });
    assert.equal(boundedMetadata.retractedPartIndexesComplete, true);

    const tooMany = Array.from({ length: 129 }, (_, index) => `<integer>${index}</integer>`).join("");
    const overBoundMetadata = parseMessageSummaryMetadata(binaryPlist(`<key>rp</key><array>${tooMany}</array>`))!;
    assert.equal(overBoundMetadata.messageSummaryInfo, null);
    assert.deepEqual(overBoundMetadata.retractedPartIndexes, []);
    assert.equal(overBoundMetadata.retractedPartIndexesComplete, false);
});

test("parseMessageSummaryMetadata records rejected edit-history bounds as incomplete", () => {
    const tooManyRevisions = Array.from({ length: MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART + 1 }, () =>
        revXml(typedStreamString("x"), D_EDIT)
    ).join("");
    const overCount = parseMessageSummaryMetadata(binaryPlist(ecXml(0, tooManyRevisions)))!;
    assert.equal(overCount.hasEditedPartField, true);
    assert.equal(overCount.editedPartsComplete, false);
    assert.equal(overCount.messageSummaryInfo, null);

    const oversizedText = typedStreamString("x".repeat(MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES + 1));
    const overText = parseMessageSummaryMetadata(binaryPlist(ecXml(0, revXml(oversizedText, D_EDIT))))!;
    assert.equal(overText.hasEditedPartField, true);
    assert.equal(overText.editedPartsComplete, false);
    assert.deepEqual(overText.messageSummaryInfo, {
        editedParts: { 0: [{ date: appleDateToUnixMs(D_EDIT, "seconds"), text: null }] }
    });
});

test("parseMessageSummaryInfo: ec accepts only canonical safe unsigned-decimal part keys", () => {
    const revision = revXml(typedStreamString("x"), D_EDIT);
    for (const key of [
        "notanum",
        "-1",
        "-0",
        "+1",
        "00",
        "01",
        "1.0",
        "1e0",
        " 1",
        "1 ",
        "10001",
        "9007199254740992"
    ]) {
        assert.equal(parseMessageSummaryInfo(binaryPlist(ecXml(key, revision))), null, key);
    }

    assert.deepEqual(parseMessageSummaryInfo(binaryPlist(ecXml("10000", revision))), {
        editedParts: {
            10000: [{ date: appleDateToUnixMs(D_EDIT, "seconds"), text: "x" }]
        }
    });
});

test("parseMessageSummaryInfo: malformed numeric aliases cannot overwrite a canonical ec key", () => {
    const canonical = ecEntryXml("1", revXml(typedStreamString("canonical"), D_EDIT));
    const alias = ecEntryXml("01", revXml(typedStreamString("alias"), D_ORIGINAL));
    for (const entries of [alias + canonical, canonical + alias]) {
        assert.deepEqual(parseMessageSummaryInfo(binaryPlist(`<key>ec</key><dict>${entries}</dict>`)), {
            editedParts: {
                1: [{ date: appleDateToUnixMs(D_EDIT, "seconds"), text: "canonical" }]
            }
        });
    }

    assert.deepEqual(
        parseMessageSummaryInfo(
            binaryPlist(`<key>ec</key><dict>${alias}</dict>` + `<key>rp</key><array><integer>2</integer></array>`)
        ),
        { retractedParts: [2] }
    );
});

test("parseMessageSummaryInfo: malformed or empty canonical ec values are omitted, leaving null", () => {
    // A valid part key with a non-array value or empty revision array carries no edit evidence.

    const nonArrayValue = binaryPlist(`<key>ec</key><dict><key>0</key><integer>5</integer></dict>`);
    assert.equal(parseMessageSummaryInfo(nonArrayValue), null);

    const emptyRevisions = binaryPlist(`<key>ec</key><dict><key>0</key><array/></dict>`);
    assert.equal(parseMessageSummaryInfo(emptyRevisions), null);
});

test("parseMessageSummaryInfo: edit + retract together, on a non-zero part index", () => {
    const blob = binaryPlist(
        ecXml(1, revXml(typedStreamString("one"), D_ORIGINAL) + revXml(typedStreamString("two"), D_EDIT)) +
            `<key>rp</key><array><integer>0</integer></array>`
    );
    assert.deepEqual(parseMessageSummaryInfo(blob), {
        editedParts: {
            1: [
                { date: appleDateToUnixMs(D_ORIGINAL, "seconds"), text: "one" },
                { date: appleDateToUnixMs(D_EDIT, "seconds"), text: "two" }
            ]
        },
        retractedParts: [0]
    });
});

test("parseMessageSummaryInfo: an optional `bcg` GUID on a revision is ignored, not surfaced", () => {
    const blob = binaryPlist(
        `<key>ec</key><dict><key>0</key><array>` +
            `<dict><key>t</key>${dataXml(typedStreamString("hey"))}<key>d</key><real>${D_EDIT}</real>` +
            `<key>bcg</key><string>DEAD-BEEF-GUID</string></dict>` +
            `</array></dict>`
    );
    assert.deepEqual(parseMessageSummaryInfo(blob), {
        editedParts: { 0: [{ date: appleDateToUnixMs(D_EDIT, "seconds"), text: "hey" }] }
    });
});

test("parseMessageSummaryInfo: a revision with a missing/garbage `d` or `t` degrades to null field, not a throw", () => {
    // `t` present but not a typedstream → text null; `d` absent → date null.
    const blob = binaryPlist(
        `<key>ec</key><dict><key>0</key><array><dict><key>t</key>${dataXml(Buffer.from("junk"))}</dict></array></dict>`
    );
    assert.deepEqual(parseMessageSummaryInfo(blob), { editedParts: { 0: [{ date: null, text: null }] } });
});

test("parseMessageSummaryInfo: null when the blob parses but carries neither edit history nor retracted parts", () => {
    // A well-formed plist with only opaque keys (otr/ust) → nothing to report → null (NOT `{}`),
    // so a caller emits the wire key only when there is real data.
    const blob = binaryPlist(
        `<key>otr</key><dict><key>0</key><dict><key>le</key><integer>3</integer></dict></dict><key>ust</key><true/>`
    );
    assert.equal(parseMessageSummaryInfo(blob), null);
    // An empty `ec`/`rp` are likewise treated as absent.
    assert.equal(parseMessageSummaryInfo(binaryPlist(`<key>ec</key><dict/><key>rp</key><array/>`)), null);
});

test("parseMessageSummaryInfo: total on junk — null, never throws (invariant 5)", () => {
    assert.equal(parseMessageSummaryInfo(null), null);
    assert.equal(parseMessageSummaryInfo(undefined), null);
    assert.equal(parseMessageSummaryInfo(42 as unknown), null);
    assert.equal(parseMessageSummaryInfo("bplist00" as unknown), null);
    assert.equal(parseMessageSummaryInfo(Buffer.alloc(0)), null);
    assert.equal(parseMessageSummaryInfo(Buffer.from("not a plist at all")), null);
    assert.equal(parseMessageSummaryInfo(Buffer.from("bplist00\x00\x01truncated-garbage")), null);
});

// --- serializeMessage integration: presence-driven emission (plan step 4.2.3) ---

test("serializeMessage: emits messageSummaryInfo only on an edited/unsent message whose blob parses", () => {
    const editBlob = binaryPlist(
        ecXml(0, revXml(typedStreamString("test one"), D_ORIGINAL) + revXml(typedStreamString("test two"), D_EDIT))
    );
    const rpBlob = binaryPlist(`<key>rp</key><array><integer>0</integer></array>`);

    // Edited (date_edited non-zero) + valid blob → key present with the parsed shape.
    const edited = serializeMessage({ guid: "g", date_edited: 748222558210354800, message_summary_info: editBlob });
    assert.deepEqual(edited.messageSummaryInfo, {
        editedParts: {
            0: [
                { date: appleDateToUnixMs(D_ORIGINAL, "seconds"), text: "test one" },
                { date: appleDateToUnixMs(D_EDIT, "seconds"), text: "test two" }
            ]
        }
    });

    // Unsent (date_retracted non-zero) + rp blob → key present with retractedParts.
    const unsent = serializeMessage({ guid: "g", date_retracted: 748222558210354800, message_summary_info: rpBlob });
    assert.deepEqual(unsent.messageSummaryInfo, { retractedParts: [0] });

    // A valid summary is self-authenticating metadata; a missing/stale date column must not hide it.
    assert.deepEqual(
        serializeMessage({ guid: "g", date_edited: 0, message_summary_info: editBlob }).messageSummaryInfo,
        {
            editedParts: {
                0: [
                    { date: appleDateToUnixMs(D_ORIGINAL, "seconds"), text: "test one" },
                    { date: appleDateToUnixMs(D_EDIT, "seconds"), text: "test two" }
                ]
            }
        }
    );

    // Edited row + garbage blob → key omitted (parser returns null).
    assert.equal(
        "messageSummaryInfo" in
            serializeMessage({ guid: "g", date_edited: 123, message_summary_info: Buffer.from("nope") }),
        false
    );

    // Edited row but the column was never projected (older macOS) → key omitted, no throw.
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g", date_edited: 123 }), false);

    // Ordinary message (no edit/retract, no blob) → key omitted, byte-identical to before.
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g" }), false);
});
