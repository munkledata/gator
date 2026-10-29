import {
    appleDateToUnixMs,
    isEmojiReaction,
    isPendingScheduled,
    REACTION_TYPES,
    SCHEDULE_TYPE
} from "../data/imessage/appleConstants";
import { attributedBodyText, decodeAttributedBodyFormatting } from "../data/imessage/attributedBody";
import { buildMessagePartProjection, type MessagePartProjection } from "../data/imessage/messagePartTopology";
import { parseMessageSummaryMetadata, type MessageSummaryInfo } from "../data/imessage/messageSummaryInfo";
import { parsePayloadData } from "../data/imessage/payloadData";
import { serializeAttachment, type AttachmentDimensions } from "./attachmentSerializer";
import { serializeChat } from "./chatSerializer";
import { serializeHandle } from "./handleSerializer";
import { MESSAGE_PART_INDEX_MAX, type MessageV1 } from "@bluebubbles/protocol";

/** Optional hydration the chat-messages handler batch-fetches and threads in per message. */
export interface MessageExtra {
    attachments?: Record<string, unknown>[];
    /**
     * Pixel dimensions for the message's image attachments, keyed by attachment GUID. When
     * present, each attachment is serialized with its dimensions; a GUID absent from the map
     * (non-image or unreadable) serializes with null dimensions.
     */
    attachmentDimensions?: Map<string, AttachmentDimensions>;
    /**
     * Describe attachments exactly as stored. By default a voice message (CAF) is described as the
     * audio/mp4 .m4a the download route serves; an export that copies the stored files sets this.
     */
    storedAttachmentTypes?: boolean;
    /** Chats this message belongs to (incremental sync routes on `chats[0].guid`). */
    chats?: Record<string, unknown>[];
    /** The message's sender handle; `null` when not resolvable (e.g. is-from-me). */
    handle?: Record<string, unknown> | null;
}

/**
 * The canonical wire shape lives in `@bluebubbles/protocol` (the frozen v1 contract).
 * Re-exported under the legacy name for back-compat; {@link serializeMessage} is
 * annotated to return it, so `tsc` enforces field-for-field conformance.
 */
export type { MessageV1 as MessageResponse } from "@bluebubbles/protocol";

/**
 * Reaction/associated-message code → wire string, byte-compatible with the legacy
 * `MessageTypeTransformer` (ReactionIdToString): a reaction code maps to its name,
 * 0 maps to null, anything else is the code stringified. Clients parse this field
 * as a string, so emitting a number would break them.
 *
 * The reaction names come from the centralized {@link REACTION_TYPES} (the single
 * source of truth, shared with `isReaction`), so the newer emoji (2006/3006) and
 * sticker (2007/3007) tapbacks serialize to "emoji"/"sticker" instead of leaking
 * their raw code. `0` (no reaction) and the legacy `1000` sticker are wire additions
 * on top of that map.
 */
function associatedMessageTypeToString(code: number | null): string | null {
    if (code == null || code === 0) return null;
    if (code === 1000) return "sticker";
    return REACTION_TYPES[code] ?? String(code);
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);
const bool = (v: unknown): boolean => v === 1 || v === true;
/** A non-zero numeric column — the 0/absent sentinel that Apple date columns use for "unset". */
const nonZero = (v: unknown): boolean => typeof v === "number" && v !== 0;

/**
 * Apple persists a reply target part as `part:range-location:range-length` text (for example
 * `2:0:0`). Do not use parseInt or silently turn an unknown value into part zero: all three
 * components must be canonical non-negative safe integers and the actionable part is bounded to
 * the same ceiling enforced by the client database.
 */
export function normalizeThreadOriginatorPart(value: unknown): number | null {
    if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
    const match = /^(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(value);
    if (!match) return null;
    const part = Number(match[1]);
    const rangeLocation = Number(match[2]);
    const rangeLength = Number(match[3]);
    if (
        !Number.isSafeInteger(part) ||
        !Number.isSafeInteger(rangeLocation) ||
        !Number.isSafeInteger(rangeLength) ||
        part > MESSAGE_PART_INDEX_MAX
    ) {
        return null;
    }
    return part;
}

/** The `text` column, or — when it's empty (edited messages) — the decoded attributedBody. */
function textOf(row: Record<string, unknown>): string | null {
    const col = str(row["text"]);
    if (col && col.length > 0) return col;
    return attributedBodyText(row["attributedBody"]);
}

/** Remove revision bodies that could otherwise disclose a retracted or ambiguously retracted part. */
function summaryForProjection(
    summary: MessageSummaryInfo | null,
    projection: MessagePartProjection
): MessageSummaryInfo | null {
    if (!summary || !projection.hasRetractionEvidence || !summary.editedParts) return summary;

    const editedParts: NonNullable<MessageSummaryInfo["editedParts"]> = {};
    const currentPartIndexes = new Set(projection.topology.currentParts.map(part => part.index));
    for (const [rawPartIndex, revisions] of Object.entries(summary.editedParts)) {
        const partIndex = Number(rawPartIndex);
        if (projection.topology.complete) {
            // Complete topology may retain history only for a part that is still current.
            if (currentPartIndexes.has(partIndex)) editedParts[partIndex] = revisions;
        } else {
            // Preserve non-content dates for compatibility, but no revision text may survive an
            // ambiguous removal boundary.
            editedParts[partIndex] = revisions.map(revision => ({ ...revision, text: null }));
        }
    }

    return {
        ...(Object.keys(editedParts).length > 0 ? { editedParts } : {}),
        ...(summary.retractedParts ? { retractedParts: summary.retractedParts } : {})
    };
}

/** Keep ordinary attachment DTOs only when the complete projection proves they still survive. */
function attachmentsForProjection(
    attachments: Record<string, unknown>[],
    projection: MessagePartProjection
): Record<string, unknown>[] {
    if (!projection.hasRetractionEvidence) return attachments;
    if (!projection.topology.complete) return [];
    const currentAttachmentGuids = new Set(
        projection.topology.currentParts.flatMap(part => part.attachmentGuids ?? [])
    );
    return attachments.filter(row => {
        const guid = str(row["guid"]);
        return guid !== null && currentAttachmentGuids.has(guid);
    });
}

/**
 * Project a raw chat.db message row (from the Phase 3 reader) into the v1 DTO.
 * Dates go through the centralized Cocoa-epoch conversion; reaction codes through
 * the centralized map. Missing columns (older macOS) serialize to null, never throw.
 */
export function serializeMessage(row: Record<string, unknown>, extra?: MessageExtra): MessageV1 {
    const pendingScheduled = isPendingScheduled(row);
    const rawSummary = row["message_summary_info"];
    const summaryMetadata = parseMessageSummaryMetadata(rawSummary);
    const partProjection = buildMessagePartProjection({
        attributedBody: row["attributedBody"],
        messageSummaryMetadata: summaryMetadata,
        messageSummaryInfoPresent:
            Object.prototype.hasOwnProperty.call(row, "message_summary_info") && rawSummary != null,
        dateRetractedPresent: nonZero(row["date_retracted"]),
        attachments: extra?.attachments,
        attachmentsHydrated: Boolean(extra && "attachments" in extra),
        partCount: row["part_count"]
    });
    const serializedText = partProjection.hasRetractionEvidence
        ? partProjection.topology.complete
            ? partProjection.currentText
            : null
        : textOf(row);
    const out: MessageV1 = {
        guid: str(row["guid"]) ?? "",
        // The chat.db ROWID, exposed under the legacy BlueBubbles field name. The app's
        // incremental sync advances its global cursor by MAX(originalROWID) per page and
        // sends it back as `afterRowId` — the monotonic, tie-free cursor (see queryAfter).
        // Null when the source row didn't project ROWID (e.g. a hydrated lastMessage).
        originalROWID: numOrNull(row["ROWID"]),
        // An EDITED message empties the `text` column and keeps its latest text in the
        // attributedBody typedstream — recover it so the edit doesn't serialize blank.
        // A partial retraction must never leak the stale original aggregate body. Only a complete
        // attributed-body + summary + attachment proof may emit surviving text; full or unknown
        // topology clears it. Ordinary/non-retracted messages preserve the established fallback.
        text: serializedText,
        // Subject is also user-authored message content. It has no per-part ownership metadata,
        // so any retraction evidence clears it instead of risking disclosure of a removed part.
        subject: partProjection.hasRetractionEvidence ? null : str(row["subject"]),
        dateCreated: appleDateToUnixMs(numOrNull(row["date"])),
        dateRead: appleDateToUnixMs(numOrNull(row["date_read"])),
        dateDelivered: appleDateToUnixMs(numOrNull(row["date_delivered"])),
        dateEdited: appleDateToUnixMs(numOrNull(row["date_edited"])),
        // An UNSENT (retracted, macOS 13+) message: date_retracted is already selected
        // (WANTED_MESSAGE_COLUMNS) and drives the update cursor, so an unsend fires an
        // updated-message with text: null — this surfaces WHY so clients can render "unsent".
        // Always emitted as number | null (style (a)); null when the column is absent/zero.
        dateRetracted: appleDateToUnixMs(numOrNull(row["date_retracted"])),
        isFromMe: bool(row["is_from_me"]),
        isDelivered: bool(row["is_delivered"]),
        isRead: bool(row["is_read"]),
        // Apple stores raw is_sent=1 even while a Send-Later row is pending. Preserve the wire
        // contract's lifecycle meaning by reporting false until schedule_state leaves {1,2}.
        isSent: pendingScheduled ? false : bool(row["is_sent"]),
        // chat.db's failure code for one of OUR sends. Presence-driven: only a non-zero (failed)
        // value on an outgoing row is emitted, so ordinary messages stay byte-identical and an
        // incoming row never looks like a failed send; absent means no reported failure.
        ...(bool(row["is_from_me"]) && nonZero(row["error"]) && Number.isSafeInteger(row["error"])
            ? { error: row["error"] as number }
            : {}),
        wasDeliveredQuietly: bool(row["was_delivered_quietly"]),
        didNotifyRecipient: bool(row["did_notify_recipient"]),
        isAudioMessage: bool(row["is_audio_message"]),
        itemType: numOrNull(row["item_type"]),
        groupTitle: str(row["group_title"]),
        groupActionType: numOrNull(row["group_action_type"]),
        associatedMessageGuid: str(row["associated_message_guid"]),
        associatedMessageType: associatedMessageTypeToString(numOrNull(row["associated_message_type"])),
        // The literal emoji grapheme for an emoji tapback (associated_message_type 2006/3006).
        // null for classic tapbacks, non-reactions, and on macOS 14- where the column doesn't exist.
        // Gated on the type so the glyph can never leak onto a non-emoji message.
        associatedMessageEmoji: isEmojiReaction(numOrNull(row["associated_message_type"]))
            ? str(row["associated_message_emoji"])
            : null,
        balloonBundleId: str(row["balloon_bundle_id"]),
        expressiveSendStyleId: str(row["expressive_send_style_id"]),
        threadOriginatorGuid: str(row["thread_originator_guid"]),
        threadOriginatorPart: str(row["thread_originator_guid"])
            ? normalizeThreadOriginatorPart(row["thread_originator_part"])
            : null,
        partCount: numOrNull(row["part_count"]),
        messagePartTopology: partProjection.topology
    };
    // Edit history & retracted (unsent) parts (macOS 13+): parse the message_summary_info blob
    // Emit bounded edit/retraction metadata whenever the blob itself proves it. Apple's `rp`
    // summary can be present before/without a reliable date column, so a date gate would lose the
    // load-bearing part-removal signal.
    const safeSummary = summaryForProjection(summaryMetadata?.messageSummaryInfo ?? null, partProjection);
    if (safeSummary) out.messageSummaryInfo = safeSummary;
    // Retraction evidence can leave the old aggregate archive behind. Never resurrect its text
    // through the rich-text field, even when a complete topology proves some plain text survives.
    if (!partProjection.hasRetractionEvidence) {
        const formattedBody = decodeAttributedBodyFormatting(row["attributedBody"]);
        if (formattedBody) out.attributedBody = formattedBody;
    }
    // Rich-link preview (URL balloons): the SENDER's device already fetched the page's
    // title/summary/image and archived it into payload_data — decode it so clients render the
    // link card without re-fetching the URL (which bot-hostile sites serve a blank shell to).
    // Presence-driven (style (b)) and double-gated: emitted only for the URL balloon bundle id
    // AND when the blob decodes to real data (a placeholder RichLink — link sent before its
    // metadata resolved — parses to null). Ordinary messages stay byte-identical to before.
    if (
        !partProjection.hasRetractionEvidence &&
        row["payload_data"] &&
        str(row["balloon_bundle_id"]) === "com.apple.messages.URLBalloonProvider"
    ) {
        const payload = parsePayloadData(row["payload_data"]);
        if (payload) out.payloadData = payload;
    }
    // Apple "Send Later" (macOS 15+): flag a scheduled message so sync/query paths (which — unlike
    // the live listener — do NOT suppress) let clients badge a synced-but-pending row. Presence-driven
    // (style (b)): emitted only when schedule_type === 2; ordinary rows and older macOS omit the key.
    if (numOrNull(row["schedule_type"]) === SCHEDULE_TYPE.SCHEDULED) out.isScheduled = true;
    // Apple's spam flag. Presence-driven on the ROW KEY: readers project `is_spam` only while the
    // operator's `exposeAppleScreening` setting is on, so the key is omitted entirely while it is off.
    if ("is_spam" in row) out.isSpam = bool(row["is_spam"]);
    // Presence (the property existing on `extra`), not value, drives each wire field: an
    // absent property means that hydration wasn't requested (key omitted — byte-identical
    // to before); a present one always emits, even when empty (`[]` / `null`).
    if (extra && "attachments" in extra) {
        const dims = extra.attachmentDimensions;
        out.attachments = attachmentsForProjection(extra.attachments ?? [], partProjection).map(row =>
            serializeAttachment(row, dims?.get(typeof row["guid"] === "string" ? (row["guid"] as string) : ""), {
                storedTypes: extra.storedAttachmentTypes === true
            })
        );
    }
    if (extra && "chats" in extra) out.chats = (extra.chats ?? []).map(row => serializeChat(row));
    if (extra && "handle" in extra) out.handle = extra.handle ? serializeHandle(extra.handle) : null;
    return out;
}
