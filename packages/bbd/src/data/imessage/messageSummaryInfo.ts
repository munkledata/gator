import {
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES
} from "@bluebubbles/protocol";
import { appleDateToUnixMs } from "./appleConstants";
import { attributedBodyText, MESSAGE_METADATA_BLOB_MAX_BYTES } from "./attributedBody";
import { parseBoundedBplist } from "./boundedBplist";

const CANONICAL_PART_INDEX = /^(?:0|[1-9][0-9]*)$/;
export {
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES
} from "@bluebubbles/protocol";

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

function canonicalPartIndex(value: string): number | null {
    if (!CANONICAL_PART_INDEX.test(value)) return null;
    const index = Number(value);
    return Number.isSafeInteger(index) && index >= 0 && index <= MESSAGE_PART_INDEX_MAX ? index : null;
}

function boundedRevisionText(value: unknown): { text: string | null; complete: boolean } {
    const text = attributedBodyText(value);
    if (text === null) return { text: null, complete: false };
    const complete =
        Buffer.byteLength(text, "utf8") <= MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES &&
        Buffer.from(text, "utf8").toString("utf8") === text
            ? true
            : false;
    return { text: complete ? text : null, complete };
}

/**
 * Public edit/retraction history decoded from `message_summary_info`.
 * Collections are bounded and over-bound inputs are omitted rather than truncated.
 */
export interface MessageSummaryInfo {
    /** Part index → ordered revisions ([0] = original … [last] = current). Omitted when no `ec`. */
    editedParts?: Record<number, { date: number | null; text: string | null }[]>;
    /** Sorted, deduplicated indexes of parts the sender unsent (`rp`). Omitted when none. */
    retractedParts?: number[];
}

export interface MessagePartRangeProof {
    index: number;
    location: number;
    length: number;
}

/** Private proof metadata used to construct the additive normalized topology. */
export interface ParsedMessageSummaryMetadata {
    messageSummaryInfo: MessageSummaryInfo | null;
    /** Exact sorted `otr` key set, or null when the source is absent/malformed/over-bound. */
    originalPartIndexes: number[] | null;
    /** Exact bounded `otr` ranges, sorted by part id, for attributed-body cross-checking. */
    originalPartRanges: MessagePartRangeProof[] | null;
    originalPartIndexesComplete: boolean;
    /** Distinguishes absent `otr` from a malformed original-range field. */
    hasOriginalPartField: boolean;
    /** Distinguishes an absent `ec` key from malformed or over-bound edit history. */
    hasEditedPartField: boolean;
    editedPartsComplete: boolean;
    /** Valid bounded subset of `rp`; exact only when `retractedPartIndexesComplete` is true. */
    retractedPartIndexes: number[];
    retractedPartIndexesComplete: boolean;
    /** Distinguishes an absent `rp` key from a malformed or explicitly empty one. */
    hasRetractedPartField: boolean;
}

function parseEditedParts(root: Record<string, unknown>): {
    editedParts: MessageSummaryInfo["editedParts"];
    present: boolean;
    complete: boolean;
} {
    const present = Object.prototype.hasOwnProperty.call(root, "ec");
    if (!present) return { editedParts: undefined, present: false, complete: true };
    const ec = root["ec"];
    if (!isRecord(ec)) return { editedParts: undefined, present: true, complete: false };
    const entries = Object.entries(ec);
    if (entries.length === 0) return { editedParts: undefined, present: true, complete: true };
    if (entries.length > MESSAGE_PART_TOPOLOGY_MAX_PARTS) {
        return { editedParts: undefined, present: true, complete: false };
    }

    let totalRevisions = 0;
    for (const [key, value] of entries) {
        if (canonicalPartIndex(key) === null || !Array.isArray(value)) continue;
        if (value.length > MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART) {
            return { editedParts: undefined, present: true, complete: false };
        }
        totalRevisions += value.length;
        if (totalRevisions > MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS) {
            return { editedParts: undefined, present: true, complete: false };
        }
    }

    let complete = true;
    const editedParts: NonNullable<MessageSummaryInfo["editedParts"]> = {};
    for (const [key, value] of entries) {
        const partIndex = canonicalPartIndex(key);
        if (partIndex === null || !Array.isArray(value) || value.length === 0) {
            complete = false;
            continue;
        }
        const revisions: { date: number | null; text: string | null }[] = [];
        for (const revision of value) {
            const record = isRecord(revision) ? revision : {};
            if (!isRecord(revision)) complete = false;
            const rawDate = record["d"];
            const convertedDate =
                typeof rawDate === "number" && Number.isFinite(rawDate) ? appleDateToUnixMs(rawDate, "seconds") : null;
            const decodedText = boundedRevisionText(record["t"]);
            if (!decodedText.complete) complete = false;
            revisions.push({
                date: convertedDate !== null && Number.isFinite(convertedDate) ? convertedDate : null,
                text: decodedText.text
            });
        }
        editedParts[partIndex] = revisions;
    }
    return {
        editedParts: Object.keys(editedParts).length > 0 ? editedParts : undefined,
        present: true,
        complete
    };
}

function parseOriginalPartIndexes(root: Record<string, unknown>): {
    indexes: number[] | null;
    ranges: MessagePartRangeProof[] | null;
    complete: boolean;
} {
    const otr = root["otr"];
    if (!isRecord(otr)) return { indexes: null, ranges: null, complete: false };
    const entries = Object.entries(otr);
    if (entries.length === 0 || entries.length > MESSAGE_PART_TOPOLOGY_MAX_PARTS) {
        return { indexes: null, ranges: null, complete: false };
    }

    const ranges: MessagePartRangeProof[] = [];
    for (const [key, range] of entries) {
        const index = canonicalPartIndex(key);
        if (index === null || !isRecord(range)) return { indexes: null, ranges: null, complete: false };
        const location = range["lo"];
        const length = range["le"];
        if (
            !Number.isSafeInteger(location) ||
            !Number.isSafeInteger(length) ||
            (location as number) < 0 ||
            (length as number) < 0 ||
            (location as number) > MESSAGE_METADATA_BLOB_MAX_BYTES ||
            (length as number) > MESSAGE_METADATA_BLOB_MAX_BYTES ||
            (location as number) + (length as number) > MESSAGE_METADATA_BLOB_MAX_BYTES
        ) {
            return { indexes: null, ranges: null, complete: false };
        }
        ranges.push({ index, location: location as number, length: length as number });
    }
    ranges.sort((left, right) => left.index - right.index);
    return { indexes: ranges.map(range => range.index), ranges, complete: true };
}

function parseRetractedPartIndexes(root: Record<string, unknown>): {
    indexes: number[];
    complete: boolean;
    present: boolean;
    overBound: boolean;
} {
    const present = Object.prototype.hasOwnProperty.call(root, "rp");
    if (!present) return { indexes: [], complete: true, present: false, overBound: false };
    const rp = root["rp"];
    if (!Array.isArray(rp)) return { indexes: [], complete: false, present: true, overBound: false };
    if (rp.length > MESSAGE_PART_TOPOLOGY_MAX_PARTS) {
        return { indexes: [], complete: false, present: true, overBound: true };
    }

    let complete = true;
    const indexes = new Set<number>();
    for (const value of rp) {
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MESSAGE_PART_INDEX_MAX) {
            complete = false;
            continue;
        }
        indexes.add(value);
    }
    return {
        indexes: [...indexes].sort((left, right) => left - right),
        complete,
        present: true,
        overBound: false
    };
}

/**
 * Decode a binary-plist summary into both the public history and private completeness evidence.
 * Total: malformed, oversized or too-costly-to-parse input returns null and never throws.
 */
export function parseMessageSummaryMetadata(blob: unknown): ParsedMessageSummaryMetadata | null {
    if (
        !Buffer.isBuffer(blob) ||
        blob.length < 8 ||
        blob.length > MESSAGE_METADATA_BLOB_MAX_BYTES ||
        blob.toString("utf8", 0, 6) !== "bplist"
    ) {
        return null;
    }
    try {
        const parsed = parseBoundedBplist(blob);
        const root = (Array.isArray(parsed) ? parsed[0] : parsed) as unknown;
        if (!isRecord(root)) return null;

        const messageSummaryInfo: MessageSummaryInfo = {};
        const edited = parseEditedParts(root);
        if (edited.editedParts) messageSummaryInfo.editedParts = edited.editedParts;

        const retracted = parseRetractedPartIndexes(root);
        if (!retracted.overBound && retracted.indexes.length > 0) {
            messageSummaryInfo.retractedParts = retracted.indexes;
        }
        const original = parseOriginalPartIndexes(root);
        return {
            messageSummaryInfo:
                messageSummaryInfo.editedParts === undefined && messageSummaryInfo.retractedParts === undefined
                    ? null
                    : messageSummaryInfo,
            originalPartIndexes: original.indexes,
            originalPartRanges: original.ranges,
            originalPartIndexesComplete: original.complete,
            hasOriginalPartField: Object.prototype.hasOwnProperty.call(root, "otr"),
            hasEditedPartField: edited.present,
            editedPartsComplete: edited.complete,
            retractedPartIndexes: retracted.indexes,
            retractedPartIndexesComplete: retracted.complete,
            hasRetractedPartField: retracted.present
        };
    } catch {
        return null;
    }
}

export function parseMessageSummaryInfo(blob: unknown): MessageSummaryInfo | null {
    return parseMessageSummaryMetadata(blob)?.messageSummaryInfo ?? null;
}
