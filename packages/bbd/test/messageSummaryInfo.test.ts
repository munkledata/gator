import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseMessageSummaryInfo } from "../src/data/imessage/messageSummaryInfo";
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

/** "streamtyped" magic + NSString class name + '+' (0x2B) marker + length byte + UTF-8 bytes. */
function typedStreamString(text: string): Buffer {
    const body = Buffer.from(text, "utf8");
    assert.ok(body.length < 0x80, "fixture text must be < 128 UTF-8 bytes");
    return Buffer.concat([
        Buffer.from("streamtyped", "latin1"),
        Buffer.from("NSString", "latin1"),
        Buffer.from([0x2b, body.length]),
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
const ecXml = (part: number, revs: string): string => `<key>ec</key><dict><key>${part}</key><array>${revs}</array></dict>`;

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
    assert.ok(date > Date.UTC(2024, 0, 1) && date < Date.UTC(2025, 0, 1), `expected 2024, got ${new Date(date).toISOString()}`);
});

test("parseMessageSummaryInfo: retracted (unsent) parts → retractedParts, editedParts omitted", () => {
    // Models the real pure-unsend rows: `rp` present, no `ec`.
    const blob = binaryPlist(`<key>rp</key><array><integer>0</integer><integer>2</integer></array>`);
    const parsed = parseMessageSummaryInfo(blob)!;
    assert.deepEqual(parsed.retractedParts, [0, 2]);
    assert.equal("editedParts" in parsed, false);
});

test("parseMessageSummaryInfo: rp with non-integer entries → only the true ints survive the filter", () => {
    // Proves the `rp.filter(Number.isInteger)` guard (source line 66) actually drops bad
    // entries: a string and a float must be discarded, the ints kept in order.
    const blob = binaryPlist(
        `<key>rp</key><array>` +
            `<integer>0</integer><string>x</string><real>2.5</real><integer>3</integer>` +
            `</array>`
    );
    const parsed = parseMessageSummaryInfo(blob)!;
    assert.deepEqual(parsed.retractedParts, [0, 3]);
    assert.equal("editedParts" in parsed, false);
});

test("parseMessageSummaryInfo: an ec whose only entry is malformed (bad key or non-array value) → null", () => {
    // Proves the ec part-index guards (source lines 52-53): a non-numeric key, a negative key,
    // and a non-array value each `continue`, leaving editedParts empty → whole result is null.
    const badKey = binaryPlist(
        `<key>ec</key><dict><key>notanum</key><array>${revXml(typedStreamString("x"), D_EDIT)}</array></dict>`
    );
    assert.equal(parseMessageSummaryInfo(badKey), null);

    const negKey = binaryPlist(
        `<key>ec</key><dict><key>-1</key><array>${revXml(typedStreamString("x"), D_EDIT)}</array></dict>`
    );
    assert.equal(parseMessageSummaryInfo(negKey), null);

    const nonArrayValue = binaryPlist(`<key>ec</key><dict><key>0</key><integer>5</integer></dict>`);
    assert.equal(parseMessageSummaryInfo(nonArrayValue), null);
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
    const blob = binaryPlist(`<key>ec</key><dict><key>0</key><array><dict><key>t</key>${dataXml(Buffer.from("junk"))}</dict></array></dict>`);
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

// --- serializeMessage integration: presence-driven, double-gated emission (plan step 4.2.3) ---

test("serializeMessage: emits messageSummaryInfo only on an edited/unsent message whose blob parses", () => {
    const editBlob = binaryPlist(ecXml(0, revXml(typedStreamString("test one"), D_ORIGINAL) + revXml(typedStreamString("test two"), D_EDIT)));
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

    // Unedited row (date_edited/date_retracted zero) even WITH a blob → key omitted (date gate).
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g", date_edited: 0, message_summary_info: editBlob }), false);

    // Edited row + garbage blob → key omitted (parser returns null).
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g", date_edited: 123, message_summary_info: Buffer.from("nope") }), false);

    // Edited row but the column was never projected (older macOS) → key omitted, no throw.
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g", date_edited: 123 }), false);

    // Ordinary message (no edit/retract, no blob) → key omitted, byte-identical to before.
    assert.equal("messageSummaryInfo" in serializeMessage({ guid: "g" }), false);
});
