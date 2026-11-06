import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { decodeAttributedBodyTopology } from "../src/data/imessage/attributedBody";
import { serializeMessage } from "../src/serialize/messageSerializer";

/**
 * Fully synthetic NSArchiver fixture built from Foundation primitives. It deliberately preserves
 * non-zero/gapped Apple part ids: text 0, attachment 2, text 5, attachment 7.
 */
const ATTRIBUTED_BODY = Buffer.from(
    "BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBKxBoZWxsb++/vHdvcmxk77+8hoQCaUkBBZKEhIQMTlNEaWN0aW9uYXJ5AJWEAWkBkoSYmB1fX2tJTU1lc3NhZ2VQYXJ0QXR0cmlidXRlTmFtZYaShISECE5TTnVtYmVyAISEB05TVmFsdWUAlYQBKoSbmwCGhpkCAZKEmpsCkoSYmCJfX2tJTUZpbGVUcmFuc2ZlckdVSURBdHRyaWJ1dGVOYW1lhpKEmJgRQVRUQUNITUVOVC1HVUlELUGGkpuShJ2en5sChoaZAwWShJqbAZKbkoSdnp+bBYaGmQQBkoSamwKSoZKEmJgRQVRUQUNITUVOVC1HVUlELUKGkpuShJ2en5sHhoaG",
    "base64"
);
/** Synthetic attributed body whose part sequence is 0, 2, 0. */
const NONCONTIGUOUS_PART_BODY = Buffer.from(
    "BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBKwNhYmOGhAJpSQEBkoSEhAxOU0RpY3Rpb25hcnkAlYQBaQGShJiYHV9fa0lNTWVzc2FnZVBhcnRBdHRyaWJ1dGVOYW1lhpKEhIQITlNOdW1iZXIAhIQHTlNWYWx1ZQCVhAEqhIQBcZ8AhoaZAgGShJqbAZKbkoSdnp+fAoaGmQMBkoSamwGSm5KchoY=",
    "base64"
);

function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "message-part-topology-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binaryPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binaryPath]);
        return fs.readFileSync(binaryPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function typedStreamString(text: string): Buffer {
    const body = Buffer.from(text, "utf8");
    assert.ok(body.length < 0x80, "fixture text must fit the one-byte typedstream length");
    return Buffer.concat([
        Buffer.from([0x04, 0x0b]), // stream version 4, signature length 11: the bytes every real blob starts with
        Buffer.from("streamtyped", "latin1"),
        Buffer.from("NSString", "latin1"),
        Buffer.from([0x2b, body.length]),
        body
    ]);
}

const revisionXml = (text: string): string =>
    `<dict><key>t</key><data>${typedStreamString(text).toString("base64")}</data><key>d</key><real>1</real></dict>`;

const originalRanges =
    `<key>otr</key><dict>` +
    `<key>0</key><dict><key>lo</key><integer>0</integer><key>le</key><integer>5</integer></dict>` +
    `<key>2</key><dict><key>lo</key><integer>5</integer><key>le</key><integer>1</integer></dict>` +
    `<key>5</key><dict><key>lo</key><integer>6</integer><key>le</key><integer>5</integer></dict>` +
    `<key>7</key><dict><key>lo</key><integer>11</integer><key>le</key><integer>1</integer></dict>` +
    `</dict>`;
const attachments = [{ guid: "ATTACHMENT-GUID-A" }, { guid: "ATTACHMENT-GUID-B" }];

test("decodeAttributedBodyTopology preserves Apple indexes, order, kinds, and attachment owners", () => {
    assert.deepEqual(decodeAttributedBodyTopology(ATTRIBUTED_BODY), {
        complete: true,
        parts: [
            { index: 0, kind: "text", location: 0, length: 5, text: "hello" },
            {
                index: 2,
                kind: "attachment",
                attachmentGuids: ["ATTACHMENT-GUID-A"],
                location: 5,
                length: 1,
                text: ""
            },
            { index: 5, kind: "text", location: 6, length: 5, text: "world" },
            {
                index: 7,
                kind: "attachment",
                attachmentGuids: ["ATTACHMENT-GUID-B"],
                location: 11,
                length: 1,
                text: ""
            }
        ],
        attachmentOwnership: [
            { attachmentGuid: "ATTACHMENT-GUID-A", partIndex: 2 },
            { attachmentGuid: "ATTACHMENT-GUID-B", partIndex: 7 }
        ]
    });
});

test("decodeAttributedBodyTopology marks a noncontiguous repeated part id incomplete", () => {
    const decoded = decodeAttributedBodyTopology(NONCONTIGUOUS_PART_BODY);
    assert.ok(decoded);
    assert.equal(decoded.complete, false);
    assert.deepEqual(
        decoded.parts.map(part => ({ index: part.index, text: part.text })),
        [
            { index: 0, text: "ac" },
            { index: 2, text: "b" }
        ]
    );
});

test("benign parsed summary derives original parts from exact attributed body but edit/retraction evidence does not", () => {
    const base = {
        guid: "message-guid",
        text: "hello world",
        attributedBody: ATTRIBUTED_BODY,
        part_count: 4,
        date_retracted: 0
    };
    const benign = serializeMessage(
        {
            ...base,
            message_summary_info: binaryPlist(`<key>eogcd</key><true/><key>ust</key><integer>1</integer>`)
        },
        { attachments }
    );
    assert.equal(benign.messagePartTopology?.complete, true);
    assert.deepEqual(benign.messagePartTopology?.originalPartIndexes, [0, 2, 5, 7]);

    const mismatchedOriginalRanges = originalRanges.replace(
        `<key>0</key><dict><key>lo</key><integer>0</integer><key>le</key><integer>5</integer></dict>`,
        `<key>0</key><dict><key>lo</key><integer>0</integer><key>le</key><integer>4</integer></dict>`
    );
    const mismatched = serializeMessage(
        { ...base, message_summary_info: binaryPlist(mismatchedOriginalRanges) },
        { attachments }
    );
    assert.equal(mismatched.messagePartTopology?.complete, false);
    const malformedOriginalRanges = serializeMessage(
        { ...base, message_summary_info: binaryPlist(`<key>otr</key><string>bad</string>`) },
        { attachments }
    );
    assert.equal(malformedOriginalRanges.messagePartTopology?.complete, false);

    for (const summary of [
        `<key>eogcd</key><true/><key>ec</key><dict/>`,
        `<key>ust</key><integer>1</integer><key>rp</key><array/>`
    ]) {
        const changed = serializeMessage({ ...base, message_summary_info: binaryPlist(summary) }, { attachments });
        assert.equal(changed.messagePartTopology?.complete, false);
    }
    const retracted = serializeMessage(
        { ...base, date_retracted: 1, message_summary_info: binaryPlist(`<key>ust</key><integer>1</integer>`) },
        { attachments }
    );
    assert.equal(retracted.messagePartTopology?.complete, false);
});

test("partial retraction emits only surviving text and retains ownership for the removed attachment part", () => {
    const summary = binaryPlist(originalRanges + `<key>rp</key><array><integer>2</integer></array>`);
    const message = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            subject: "STALE SUBJECT",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: summary,
            part_count: 3
        },
        { attachments }
    );

    assert.equal(message.text, "helloworld");
    assert.equal(message.subject, null);
    assert.deepEqual(
        message.attachments?.map(attachment => attachment.guid),
        ["ATTACHMENT-GUID-B"]
    );
    assert.deepEqual(message.messageSummaryInfo, { retractedParts: [2] });
    assert.deepEqual(message.messagePartTopology, {
        complete: true,
        originalPartIndexes: [0, 2, 5, 7],
        currentParts: [
            { index: 0, kind: "text" },
            { index: 5, kind: "text" },
            { index: 7, kind: "attachment", attachmentGuids: ["ATTACHMENT-GUID-B"] }
        ],
        attachmentOwnership: [
            { attachmentGuid: "ATTACHMENT-GUID-A", partIndex: 2 },
            { attachmentGuid: "ATTACHMENT-GUID-B", partIndex: 7 }
        ]
    });
});

test("full retraction clears body but preserves original ownership evidence", () => {
    const summary = binaryPlist(
        originalRanges +
            `<key>rp</key><array><integer>0</integer><integer>2</integer><integer>5</integer><integer>7</integer></array>`
    );
    const message = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: summary,
            part_count: 0
        },
        { attachments }
    );

    assert.equal(message.text, null);
    assert.deepEqual(message.attachments, []);
    assert.equal(message.messagePartTopology?.complete, true);
    assert.deepEqual(message.messagePartTopology?.currentParts, []);
    assert.deepEqual(message.messagePartTopology?.attachmentOwnership, [
        { attachmentGuid: "ATTACHMENT-GUID-A", partIndex: 2 },
        { attachmentGuid: "ATTACHMENT-GUID-B", partIndex: 7 }
    ]);
});

test("lean or mismatched attachment hydration fails closed and clears a retracted aggregate body", () => {
    const summary = binaryPlist(originalRanges + `<key>rp</key><array><integer>2</integer></array>`);
    const lean = serializeMessage({
        guid: "message-guid",
        text: "STALE ORIGINAL BODY",
        attributedBody: ATTRIBUTED_BODY,
        message_summary_info: summary,
        part_count: 3
    });
    assert.equal(lean.messagePartTopology?.complete, false);
    assert.equal(lean.text, null);

    const unexpectedAttachment = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: summary,
            part_count: 3
        },
        { attachments: [...attachments, { guid: "UNOWNED-GUID" }] }
    );
    assert.equal(unexpectedAttachment.messagePartTopology?.complete, false);
    assert.equal(unexpectedAttachment.text, null);
    assert.deepEqual(unexpectedAttachment.attachments, []);
});

test("complete topology requires exact attachment hydration, including retracted owners", () => {
    const summary = binaryPlist(originalRanges + `<key>rp</key><array><integer>2</integer></array>`);
    for (const hydrated of [[], [attachments[0]!]]) {
        const message = serializeMessage(
            {
                guid: "message-guid",
                text: "STALE ORIGINAL BODY",
                attributedBody: ATTRIBUTED_BODY,
                message_summary_info: summary,
                part_count: 3
            },
            { attachments: hydrated }
        );
        assert.equal(message.messagePartTopology?.complete, false);
        assert.equal(message.text, null);
        assert.deepEqual(message.attachments, []);
    }
});

test("retraction strips removed edit history and nulls all revision text when proof is incomplete", () => {
    const edits =
        `<key>ec</key><dict>` +
        `<key>2</key><array>${revisionXml("removed secret")}</array>` +
        `<key>5</key><array>${revisionXml("surviving history")}</array>` +
        `</dict>`;
    const completeSummary = binaryPlist(originalRanges + edits + `<key>rp</key><array><integer>2</integer></array>`);
    const complete = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            subject: "STALE SUBJECT",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: completeSummary,
            part_count: 3
        },
        { attachments }
    );
    assert.equal(complete.messagePartTopology?.complete, true);
    assert.deepEqual(complete.messageSummaryInfo, {
        editedParts: { 5: [{ date: 978_307_201_000, text: "surviving history" }] },
        retractedParts: [2]
    });
    assert.equal(complete.subject, null);

    const mismatchedRanges = originalRanges.replace(
        `<key>5</key><dict><key>lo</key><integer>6</integer><key>le</key><integer>5</integer></dict>`,
        `<key>5</key><dict><key>lo</key><integer>6</integer><key>le</key><integer>4</integer></dict>`
    );
    const incomplete = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            subject: "STALE SUBJECT",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: binaryPlist(
                mismatchedRanges + edits + `<key>rp</key><array><integer>2</integer></array>`
            ),
            part_count: 3
        },
        { attachments }
    );
    assert.equal(incomplete.messagePartTopology?.complete, false);
    assert.equal(incomplete.text, null);
    assert.equal(incomplete.subject, null);
    assert.deepEqual(incomplete.attachments, []);
    assert.deepEqual(incomplete.messageSummaryInfo, {
        editedParts: {
            2: [{ date: 978_307_201_000, text: null }],
            5: [{ date: 978_307_201_000, text: null }]
        },
        retractedParts: [2]
    });
});

test("rejected edit-history structure lowers topology completeness", () => {
    const malformedEdits = `<key>ec</key><dict><key>01</key><array>${revisionXml("secret")}</array></dict>`;
    const message = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: binaryPlist(
                originalRanges + malformedEdits + `<key>rp</key><array><integer>2</integer></array>`
            ),
            part_count: 3
        },
        { attachments }
    );
    assert.equal(message.messagePartTopology?.complete, false);
    assert.equal(message.text, null);
});

test("pure rp metadata is emitted and sanitized without relying on a date gate", () => {
    const summary = binaryPlist(originalRanges + `<key>rp</key><array><integer>0</integer></array>`);
    const message = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: summary,
            part_count: 3,
            date_edited: 0,
            date_retracted: 0
        },
        { attachments }
    );

    assert.deepEqual(message.messageSummaryInfo, { retractedParts: [0] });
    assert.equal(message.messagePartTopology?.complete, true);
    assert.equal(message.text, "world");
});

test("undecodable summary or a retraction date without exact rp ids clears stale body", () => {
    const malformedSummary = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: Buffer.from("bplist00-truncated"),
            part_count: 4
        },
        { attachments }
    );
    assert.equal(malformedSummary.messagePartTopology?.complete, false);
    assert.equal(malformedSummary.text, null);

    const missingRetractedIds = serializeMessage(
        {
            guid: "message-guid",
            text: "STALE ORIGINAL BODY",
            attributedBody: ATTRIBUTED_BODY,
            message_summary_info: binaryPlist(originalRanges),
            date_retracted: 1,
            part_count: 4
        },
        { attachments }
    );
    assert.equal(missingRetractedIds.messagePartTopology?.complete, false);
    assert.equal(missingRetractedIds.text, null);
});
