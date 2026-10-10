import { createHash } from "node:crypto";

/**
 * Deterministic error-report fingerprinting — the server's "categorization" of uploaded client
 * errors. Like Sentry issue grouping, the same logical error always hashes to the same fingerprint
 * regardless of the volatile bits (ids, timestamps, addresses, line/column numbers) so occurrences
 * cluster into one bucket. Pure + dependency-free (node:crypto), so it's `node:test`-friendly.
 */

export interface FingerprintInput {
    level: string;
    message: string;
    stack?: string;
    tag?: string;
}

export interface Fingerprint {
    /** 16-hex-char stable id (sha1 prefix); also the index category key and legacy sample stem. */
    fingerprint: string;
    /** A human-readable sample (the original message, capped). */
    title: string;
    /** The normalized top stack frame the fingerprint is grouped on. */
    topFrame: string;
    /** The normalized message the fingerprint is grouped on. */
    normalizedMessage: string;
}

const MAX_TITLE = 200;
const MAX_NORM = 200;
const HERMES_POSITION = /:\d+:\d+$/;

/**
 * A Hermes frame ends with `name@source:line:column`. This gives the same answers as the old
 * regex /\S+@\S+:\d+:\d+$/, but reads the line once; the old regex retried every way of splitting
 * the line and took seconds on one long line of '@' characters.
 */
function isHermesFrame(line: string): boolean {
    const token = line.split(/\s/).pop() ?? ""; // the last run of non-space characters
    const at = token.indexOf("@", 1); // an '@' with at least one character before it
    const position = HERMES_POSITION.exec(token); // the trailing ":line:column"
    // At least one character must sit between the '@' and the ":line:column".
    return at !== -1 && position !== null && position.index > at + 1;
}

/**
 * Strip the volatile parts of a string so logically-identical errors normalize to the same text:
 * URLs → `<url>`, UUIDs → `<uuid>`, hex blobs → `<hex>`, `:line:col` → `:<pos>`, bare numbers → `<n>`,
 * whitespace collapsed. Order matters (URLs/UUIDs before the generic number pass).
 */
export function normalize(input: string): string {
    return input
        .replace(/https?:\/\/[^\s"')]+/gi, "<url>")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
        .replace(/0x[0-9a-f]+/gi, "<hex>")
        .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
        .replace(/:\d+:\d+/g, ":<pos>")
        .replace(/\b\d+\b/g, "<n>")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_NORM);
}

/**
 * Extract + normalize the first stack frame (the primary grouping signal). Handles both V8-style
 * (`    at fn (file:line:col)`) and Hermes-style (`fn@file:line:col`) frames. Returns "" when there
 * is no usable frame.
 */
export function topFrame(stack: string | undefined): string {
    if (!stack) return "";
    for (const raw of stack.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        // Skip leading message lines. Hermes frames end with `name@source:line:column`.
        if (line.startsWith("at ") || isHermesFrame(line)) {
            return normalize(line);
        }
    }
    return "";
}

/** Compute the fingerprint + grouping fields for one report. */
export function fingerprintReport(input: FingerprintInput): Fingerprint {
    const normalizedMessage = normalize(input.message);
    const frame = topFrame(input.stack);
    const key = `${input.level}\n${input.tag ?? ""}\n${normalizedMessage}\n${frame}`;
    const fingerprint = createHash("sha1").update(key).digest("hex").slice(0, 16);
    return {
        fingerprint,
        title: input.message.slice(0, MAX_TITLE),
        topFrame: frame,
        normalizedMessage
    };
}
