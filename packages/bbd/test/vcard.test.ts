import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVCard, escapeVCardValue, formattedName, contactFileName } from "../src/messaging/vcard";

test("escapeVCardValue escapes backslash, comma, semicolon, and newlines (RFC 2426)", () => {
    // Backslash must be escaped first so the escapes we add aren't doubled.
    assert.equal(escapeVCardValue("a\\b"), "a\\\\b");
    assert.equal(escapeVCardValue("Smith, John"), "Smith\\, John");
    assert.equal(escapeVCardValue("a;b"), "a\\;b");
    assert.equal(escapeVCardValue("line1\nline2"), "line1\\nline2");
    assert.equal(escapeVCardValue("crlf\r\nhere"), "crlf\\nhere");
    // Combined, applied in the right order.
    assert.equal(escapeVCardValue("x\\;,\n"), "x\\\\\\;\\,\\n");
});

test("buildVCard produces a minimal, valid card from just a first name", () => {
    const vcf = buildVCard({ firstName: "Ada" });
    assert.deepEqual(vcf.split("\r\n"), [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "N:;Ada;;;",
        "FN:Ada",
        "END:VCARD",
        "" // trailing CRLF leaves an empty final element
    ]);
});

test("buildVCard uses CRLF line endings and a trailing CRLF", () => {
    const vcf = buildVCard({ firstName: "Ada", lastName: "Lovelace" });
    assert.ok(vcf.startsWith("BEGIN:VCARD\r\n"), "opens with CRLF");
    assert.ok(vcf.endsWith("END:VCARD\r\n"), "ends with END:VCARD + trailing CRLF");
    assert.ok(!vcf.includes("\n\n"), "no bare LF anywhere");
    // Every separator is a full CRLF (no lone LF).
    assert.equal(vcf.replace(/\r\n/g, "").includes("\n"), false);
});

test("buildVCard folds long multibyte values at 75 UTF-8 octets without losing text", () => {
    const name = "研究所".repeat(30);
    const organization = "開発機構".repeat(30);
    const vcf = buildVCard({ firstName: name, organization });
    const physicalLines = vcf.split("\r\n").filter(line => line.length > 0);

    for (const line of physicalLines) {
        assert.ok(Buffer.byteLength(line, "utf8") <= 75, `physical line exceeds 75 octets: ${Buffer.byteLength(line, "utf8")}`);
    }
    assert.ok(physicalLines.some(line => line.startsWith(" ")), "long values produce at least one folded continuation");

    const unfoldedLines = vcf.replace(/\r\n[ \t]/g, "").split("\r\n");
    assert.ok(unfoldedLines.includes(`FN:${escapeVCardValue(name)}`));
    assert.ok(unfoldedLines.includes(`ORG:${escapeVCardValue(organization)}`));
});

test("buildVCard renders N, FN, ORG, TEL;TYPE=, EMAIL;TYPE= for a full contact", () => {
    const vcf = buildVCard({
        firstName: "Ada",
        lastName: "Lovelace",
        organization: "Analytical Engine",
        phones: [
            { number: "+15551234567", label: "cell" },
            { number: "+15559876543" } // no label → default CELL
        ],
        emails: [
            { address: "ada@example.com", label: "work" },
            { address: "ada@home.com" } // no label → default INTERNET
        ]
    });
    const lines = vcf.split("\r\n");
    assert.ok(lines.includes("N:Lovelace;Ada;;;"));
    assert.ok(lines.includes("FN:Ada Lovelace"));
    assert.ok(lines.includes("ORG:Analytical Engine"));
    assert.ok(lines.includes("TEL;TYPE=CELL:+15551234567"));
    assert.ok(lines.includes("TEL;TYPE=CELL:+15559876543"));
    assert.ok(lines.includes("EMAIL;TYPE=WORK:ada@example.com"));
    assert.ok(lines.includes("EMAIL;TYPE=INTERNET:ada@home.com"));
});

test("buildVCard escapes special characters inside values (not the N separators)", () => {
    const vcf = buildVCard({ firstName: "John", lastName: "Smith, Jr;", organization: "A;B\\C" });
    const lines = vcf.split("\r\n");
    // The N component separators (the four ;) stay bare; only the value's own ; , \ are escaped.
    assert.ok(lines.includes("N:Smith\\, Jr\\;;John;;;"));
    assert.ok(lines.includes("ORG:A\\;B\\\\C"));
});

test("buildVCard skips blank phone numbers and email addresses", () => {
    const vcf = buildVCard({
        firstName: "Ada",
        phones: [{ number: "   " }, { number: "+15551234567" }],
        emails: [{ address: "" }]
    });
    const tels = vcf.split("\r\n").filter(l => l.startsWith("TEL"));
    assert.deepEqual(tels, ["TEL;TYPE=CELL:+15551234567"]);
    assert.equal(vcf.includes("EMAIL"), false);
});

test("formattedName falls back org → phone → email → 'Contact'", () => {
    assert.equal(formattedName({ firstName: "Ada", lastName: "Lovelace" }), "Ada Lovelace");
    assert.equal(formattedName({ organization: "ACME" }), "ACME");
    assert.equal(formattedName({ phones: [{ number: "+15551234567" }] }), "+15551234567");
    assert.equal(formattedName({ emails: [{ address: "x@y.com" }] }), "x@y.com");
    assert.equal(formattedName({}), "Contact");
});

test("contactFileName sanitizes the name and always ends in .vcf", () => {
    assert.equal(contactFileName({ firstName: "Ada", lastName: "Lovelace" }), "Ada_Lovelace.vcf");
    // Path separators, dots, and other unsafe chars are stripped; spaces collapse to _.
    assert.equal(contactFileName({ firstName: "../etc", lastName: "pa.ss/wd" }), "etc_passwd.vcf");
    // A name with no usable characters falls back to "contact.vcf".
    assert.equal(contactFileName({ firstName: "李", lastName: "明" }), "contact.vcf");
    assert.equal(contactFileName({}), "Contact.vcf");
});
