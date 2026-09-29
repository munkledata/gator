import {
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    type MessagePartTopologyV1
} from "@bluebubbles/protocol";
import { decodeAttributedBodyTopology, type DecodedAttributedBodyPart } from "./attributedBody";
import type { ParsedMessageSummaryMetadata } from "./messageSummaryInfo";

export interface MessagePartProjection {
    topology: MessagePartTopologyV1;
    /** Exact text from surviving text parts when topology is complete; otherwise null. */
    currentText: string | null;
    /** True when body fields must be sanitized through this projection. */
    hasRetractionEvidence: boolean;
}

export interface MessagePartProjectionInput {
    attributedBody: unknown;
    messageSummaryMetadata: ParsedMessageSummaryMetadata | null;
    /** True only when the source row actually projected a non-null summary blob. */
    messageSummaryInfoPresent: boolean;
    /** Whole-message/per-part Apple retraction timestamp evidence. */
    dateRetractedPresent: boolean;
    /** Raw hydrated attachment rows. Absence means the read was lean and cannot prove ownership. */
    attachments?: Record<string, unknown>[];
    attachmentsHydrated: boolean;
    partCount: unknown;
}

function boundedAttachmentGuid(value: unknown): string | null {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        Buffer.byteLength(value, "utf8") > MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES ||
        Buffer.from(value, "utf8").toString("utf8") !== value
    ) {
        return null;
    }
    return value;
}

function hydratedAttachmentGuids(input: MessagePartProjectionInput): {
    guids: Set<string>;
    complete: boolean;
} {
    if (!input.attachmentsHydrated) return { guids: new Set(), complete: false };
    const rows = input.attachments ?? [];
    if (rows.length > MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP) return { guids: new Set(), complete: false };
    const guids = new Set<string>();
    for (const row of rows) {
        const guid = boundedAttachmentGuid(row?.["guid"]);
        if (guid === null) return { guids, complete: false };
        guids.add(guid);
    }
    return { guids, complete: guids.size <= MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP };
}

function decodedOriginalIndexes(parts: DecodedAttributedBodyPart[]): number[] {
    return [...new Set(parts.map(part => part.index))].sort((left, right) => left - right);
}

function equalNumberSets(left: readonly number[], right: readonly number[]): boolean {
    if (left.length !== right.length) return false;
    const values = new Set(left);
    return right.every(value => values.has(value));
}

function exactOriginalRangesMatch(
    decodedParts: readonly DecodedAttributedBodyPart[],
    summary: ParsedMessageSummaryMetadata | null
): boolean {
    const ranges = summary?.originalPartRanges;
    if (!ranges || ranges.length !== decodedParts.length) return false;
    const decodedByIndex = new Map(decodedParts.map(part => [part.index, part]));
    return ranges.every(range => {
        const part = decodedByIndex.get(range.index);
        return part?.location === range.location && part.length === range.length;
    });
}

function hasRetractionEvidence(
    input: MessagePartProjectionInput,
    summary: ParsedMessageSummaryMetadata | null
): boolean {
    if (input.dateRetractedPresent) return true;
    // A projected-but-undecodable summary could contain `rp`; retaining the ordinary body would
    // risk sending stale retracted content alongside an explicitly incomplete topology.
    if (input.messageSummaryInfoPresent && summary === null) return true;
    if (!summary?.hasRetractedPartField) return false;
    return !summary.retractedPartIndexesComplete || summary.retractedPartIndexes.length > 0;
}

/**
 * Build normalized Apple part topology without inferring ownership from ROWIDs or join order.
 * `complete` is true only when archive identity, original/retracted sets, and every hydrated
 * attachment owner are proven. Ownership for a retracted original part deliberately remains in
 * `attachmentOwnership` even though that part is absent from `currentParts`.
 */
export function buildMessagePartProjection(input: MessagePartProjectionInput): MessagePartProjection {
    const decoded = decodeAttributedBodyTopology(input.attributedBody);
    const summary = input.messageSummaryMetadata;
    const retractionEvidence = hasRetractionEvidence(input, summary);

    let complete = decoded?.complete === true;
    const decodedParts = decoded?.parts ?? [];
    // Ordinary Messages summaries can contain unrelated keys (for example eogcd/ust) without
    // any edit or retraction. In that case the exact attributed body remains the original-part
    // proof. A malformed summary or any edit/retraction evidence still requires summary proof.
    const summaryRequired =
        input.dateRetractedPresent ||
        (input.messageSummaryInfoPresent &&
            (summary === null ||
                summary.hasEditedPartField ||
                summary.hasRetractedPartField ||
                (summary.hasOriginalPartField && !summary.originalPartIndexesComplete)));

    let originalPartIndexes: number[];
    if (summary?.originalPartIndexesComplete && summary.originalPartIndexes !== null) {
        originalPartIndexes = summary.originalPartIndexes;
    } else if (!summaryRequired && decoded) {
        originalPartIndexes = decodedOriginalIndexes(decodedParts);
    } else {
        originalPartIndexes = [];
        complete = false;
    }

    const retractedPartIndexes = summary?.retractedPartIndexes ?? [];
    if (summaryRequired && (!summary || !summary.retractedPartIndexesComplete)) complete = false;
    if (summaryRequired && (!summary || !summary.originalPartIndexesComplete)) complete = false;
    // Even a non-edit summary that supplies original ranges must agree with the archive.
    if ((summaryRequired || summary?.originalPartIndexesComplete) && !exactOriginalRangesMatch(decodedParts, summary)) {
        complete = false;
    }
    if (summary?.hasEditedPartField && !summary.editedPartsComplete) complete = false;
    if (input.dateRetractedPresent && (!summary?.hasRetractedPartField || summary.retractedPartIndexes.length === 0)) {
        // A row-level retraction timestamp without exact affected part ids proves a retraction but
        // not which parts survived. Keep topology/body fail-closed instead of treating every part
        // in the archive as current.
        complete = false;
    }

    const originalSet = new Set(originalPartIndexes);
    const retractedSet = new Set(retractedPartIndexes);
    if (retractedPartIndexes.some(index => !originalSet.has(index))) complete = false;
    if (originalPartIndexes.length === 0 || originalPartIndexes.length > MESSAGE_PART_TOPOLOGY_MAX_PARTS) {
        complete = false;
    }

    const currentDecodedParts = decodedParts.filter(part => !retractedSet.has(part.index));
    const expectedCurrentIndexes = originalPartIndexes.filter(index => !retractedSet.has(index));
    if (
        !equalNumberSets(
            currentDecodedParts.map(part => part.index),
            expectedCurrentIndexes
        )
    )
        complete = false;
    if (decodedParts.some(part => !originalSet.has(part.index))) complete = false;
    if (currentDecodedParts.some(part => part.kind === "unknown")) complete = false;

    const attachmentOwnership = decoded?.attachmentOwnership ?? [];
    if (
        attachmentOwnership.length > MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP ||
        attachmentOwnership.some(owner => !originalSet.has(owner.partIndex))
    ) {
        complete = false;
    }
    const ownershipByGuid = new Map(attachmentOwnership.map(owner => [owner.attachmentGuid, owner.partIndex]));
    if (ownershipByGuid.size !== attachmentOwnership.length) complete = false;

    const hydrated = hydratedAttachmentGuids(input);
    if (!hydrated.complete) complete = false;
    if (
        hydrated.guids.size !== ownershipByGuid.size ||
        [...hydrated.guids].some(guid => !ownershipByGuid.has(guid)) ||
        [...ownershipByGuid.keys()].some(guid => !hydrated.guids.has(guid))
    ) {
        complete = false;
    }

    if (input.partCount !== undefined && input.partCount !== null) {
        if (
            !Number.isSafeInteger(input.partCount) ||
            (input.partCount as number) < 0 ||
            (input.partCount as number) > MESSAGE_PART_TOPOLOGY_MAX_PARTS ||
            input.partCount !== expectedCurrentIndexes.length
        ) {
            complete = false;
        }
    }

    const currentParts = currentDecodedParts.map(part => ({
        index: part.index,
        kind: part.kind,
        ...(part.attachmentGuids && part.attachmentGuids.length > 0 ? { attachmentGuids: part.attachmentGuids } : {})
    }));
    const currentText = complete
        ? currentDecodedParts
              .filter(part => part.kind === "text")
              .map(part => part.text)
              .join("") || null
        : null;

    return {
        topology: {
            complete,
            originalPartIndexes,
            currentParts,
            attachmentOwnership
        },
        currentText,
        hasRetractionEvidence: retractionEvidence
    };
}
