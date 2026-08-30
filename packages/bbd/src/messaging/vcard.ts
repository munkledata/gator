import type { ContactCardV1 } from "@bluebubbles/protocol";

/**
 * A tiny, pure vCard 3.0 builder. Turns a structured {@link ContactCardV1} into a standards-correct
 * .vcf text so the `send-contact` action can ship a contact card as an attachment without the client
 * ever assembling one. Kept dependency-free and side-effect-free so it's trivially unit-testable.
 *
 * vCard 3.0 (RFC 2426) specifics honored here:
 *  - lines are separated by CRLF (`\r\n`), including a trailing CRLF after END:VCARD;
 *  - VERSION and FN are mandatory (FN = the display name);
 *  - within a property value, `\`, `,`, `;` and newlines are escaped (`\\`, `\,`, `\;`, `\n`);
 *  - the structured `N` field's five components are separated by *unescaped* semicolons, so each
 *    component is escaped on its own before being joined.
 *  - logical lines are folded to at most 75 UTF-8 octets, with a single-space continuation prefix.
 */

/** Line separator per RFC 2426 — vCard is a CRLF-delimited format. */
const CRLF = "\r\n";

/** Fold one logical line without splitting a Unicode code point. */
function foldLine(line: string): string[] {
    const folded: string[] = [];
    let current = "";
    let currentBytes = 0;
    for (const codePoint of line) {
        const codePointBytes = Buffer.byteLength(codePoint, "utf8");
        if (currentBytes + codePointBytes > 75) {
            folded.push(current);
            current = ` ${codePoint}`;
            currentBytes = 1 + codePointBytes;
        } else {
            current += codePoint;
            currentBytes += codePointBytes;
        }
    }
    folded.push(current);
    return folded;
}

/**
 * Escape a single vCard property VALUE (not a component separator). Backslash is escaped first so
 * the escapes we add afterwards aren't doubled; newlines (in any form) collapse to the literal `\n`.
 */
export function escapeVCardValue(value: string): string {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/\r\n|\r|\n/g, "\\n")
        .replace(/,/g, "\\,")
        .replace(/;/g, "\\;");
}

/**
 * Turn an optional label ("cell", "Home", "work phone") into a vCard TYPE token — uppercased and
 * stripped to letters/digits (TYPE values are tokens). Empty/absent → the given default
 * ("CELL" for phones, "INTERNET" for emails).
 */
function typeParam(label: string | undefined, fallback: string): string {
    const cleaned = (label ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * The display name (FN, which is mandatory in vCard 3.0). Prefers "First Last"; falls back to the
 * organization, then the first phone, then the first email, and finally the literal "Contact" so
 * FN is never empty even for a bare contact.
 */
export function formattedName(contact: ContactCardV1): string {
    const name = [contact.firstName, contact.lastName]
        .map(s => (s ?? "").trim())
        .filter(Boolean)
        .join(" ");
    if (name) return name;
    const org = (contact.organization ?? "").trim();
    if (org) return org;
    const phone = (contact.phones ?? []).find(p => (p.number ?? "").trim());
    if (phone) return phone.number.trim();
    const email = (contact.emails ?? []).find(e => (e.address ?? "").trim());
    if (email) return email.address.trim();
    return "Contact";
}

/**
 * Build a vCard 3.0 document (CRLF line endings, trailing CRLF) from a {@link ContactCardV1}.
 * Blank phone numbers / email addresses are skipped. The caller is responsible for validating that
 * the contact isn't entirely empty — this builder is total and will still emit a valid card (with a
 * "Contact" FN) if handed nothing.
 */
export function buildVCard(contact: ContactCardV1): string {
    const first = (contact.firstName ?? "").trim();
    const last = (contact.lastName ?? "").trim();
    const org = (contact.organization ?? "").trim();

    const lines: string[] = ["BEGIN:VCARD", "VERSION:3.0"];
    // N: Family;Given;Additional;Prefixes;Suffixes — components joined by UNESCAPED semicolons,
    // so each component value is escaped individually.
    lines.push(`N:${escapeVCardValue(last)};${escapeVCardValue(first)};;;`);
    lines.push(`FN:${escapeVCardValue(formattedName(contact))}`);
    if (org) lines.push(`ORG:${escapeVCardValue(org)}`);
    for (const p of contact.phones ?? []) {
        const num = (p.number ?? "").trim();
        if (!num) continue;
        lines.push(`TEL;TYPE=${typeParam(p.label, "CELL")}:${escapeVCardValue(num)}`);
    }
    for (const e of contact.emails ?? []) {
        const addr = (e.address ?? "").trim();
        if (!addr) continue;
        lines.push(`EMAIL;TYPE=${typeParam(e.label, "INTERNET")}:${escapeVCardValue(addr)}`);
    }
    lines.push("END:VCARD");
    return lines.flatMap(foldLine).join(CRLF) + CRLF;
}

/**
 * Derive a safe .vcf file name from the contact's display name — letters/digits/space/`-`/`_` only
 * (spaces collapse to `_`), so it can't contain path separators, dots, or other surprises. Falls
 * back to "contact.vcf" when the name has no usable characters (e.g. a non-Latin-only name).
 */
export function contactFileName(contact: ContactCardV1): string {
    const safe = formattedName(contact)
        .replace(/[^A-Za-z0-9 _-]+/g, "")
        .trim()
        .replace(/\s+/g, "_");
    return `${safe.length > 0 ? safe : "contact"}.vcf`;
}
