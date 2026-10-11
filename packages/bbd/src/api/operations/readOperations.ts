import { z } from "zod";
import { AdminDashboardOperations, MessageAttributedBodySchema } from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import { NotFoundError } from "../execute";
import type { ChatReader } from "../../data/imessage/ChatReader";
import type { HandleReader } from "../../data/imessage/HandleReader";
import type { AttachmentReader } from "../../data/imessage/AttachmentReader";
import type { MessageReader } from "../../data/imessage/MessageReader";
import type { DeletedMessageReader } from "../../data/imessage/DeletedMessageReader";
import type { DeletionObservationStore } from "../../data/config-db/DeletionObservationStore";
import { DeletionObservationCoordinator } from "../../data/imessage/DeletionObservationCoordinator";
import { COCOA_EPOCH_UNIX_MS, appleDateToUnixMs, unixMsToAppleNanos } from "../../data/imessage/appleConstants";
import { serializeChat, type ChatExtra } from "../../serialize/chatSerializer";
import { serializeMessage, type MessageExtra } from "../../serialize/messageSerializer";
import { serializeHandle } from "../../serialize/handleSerializer";
import { serializeAttachment, type AttachmentDimensions } from "../../serialize/attachmentSerializer";
import type { AttachmentDimensionService } from "../../data/imessage/attachmentDimensions";
import {
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES,
    type ChatV1,
    type MessageDeletedPageV1
} from "@bluebubbles/protocol";
import {
    DELETION_CURSOR_MAX_LENGTH,
    SQLITE_INT64_MAX,
    decodeDeletionCursor,
    decodeDeletionLedgerCursor,
    encodeDeletionCursor,
    encodeDeletionLedgerCursor,
    type DeletionContinuation
} from "../deletionCursor";
import type { RcsSidecarConversation, RcsSidecarMessage } from "../../rcs/rcsTypes";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../../rcs/rcsAttemptCorrelation";
import {
    isRcsChatGuid,
    mapRcsConversationToChat,
    mapRcsMessageToMessageV1,
    rcsConversationIdFromGuid,
    rcsHandle
} from "../../rcs/rcsMapping";
import { isRcsProviderEpoch } from "../../rcs/rcsProviderIdentity";
import { MessageStateError } from "../../data/config-db/MessageStateStore";
import { MESSAGE_STATE_PRESENCE_LIMIT } from "@bluebubbles/protocol";
import { MESSAGE_STATE_ERRORS, MessageStateIdentity, MessageStateSequence } from "./messageStateOperations";
import type { MessagePresence } from "../../data/imessage/MessageStateReader";

const Pagination = {
    limit: z.coerce.number().int().min(1).max(1000).optional(),
    offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
};
const DEFAULT_LIST_PAGE_LIMIT = 1000;
const DEFAULT_CHAT_MESSAGE_PAGE_LIMIT = 25;
const hasSafePaginationWindow = (input: { limit?: number; offset?: number }): boolean =>
    input.limit === undefined || (input.offset ?? 0) <= Number.MAX_SAFE_INTEGER - input.limit;

// `with` here is the app's comma-string query param (e.g.
// "chats,chats.participants,attachments,attributedBody,..."); an array is also tolerated.
// Normalized to a Set by {@link wantSet}; only the `attachments` token is acted on, the
// rest are ignored, so it's forward-compatible with future hydration kinds.
const GetChatMessagesInput = z
    .object({
        guid: z.string().min(1),
        with: z.union([z.string(), z.array(z.string())]).optional(),
        ...Pagination
    })
    .refine(hasSafePaginationWindow, "offset plus limit must be a safe integer");
const GetHandlesInput = z
    .object({ ...Pagination })
    .refine(hasSafePaginationWindow, "offset plus limit must be a safe integer");
const GetAttachmentsInput = z.object({ guid: z.string().min(1) });

// Global incremental message query (app wake/reconnect sync). The app pages every
// message after a global cursor, oldest-first, to update its DB. `limit` is clamped to a
// sane max so a hostile/huge value can't pull the whole table in one shot. `afterRowId`
// is the preferred cursor; `after`/`afterTimestamp` are the Unix-ms fallback (the app
// sends `after`, alias `afterTimestamp` is also accepted). `with` mirrors the chat-
// messages param (comma-string or array → Set via wantSet); `sort` is accepted and
// ignored (the query is always oldest-first, which is what the app requests with 'ASC').
const QUERY_MESSAGES_MAX_LIMIT = 1000;
const QueryMessagesInput = z.object({
    limit: z.coerce.number().int().min(1).optional(),
    afterRowId: z.coerce.number().int().min(0).optional(),
    after: z.coerce.number().int().min(0).optional(),
    afterTimestamp: z.coerce.number().int().min(0).optional(),
    with: z.union([z.string(), z.array(z.string())]).optional(),
    sort: z.string().optional()
});

// Deletion catch-up sync (R1). A `message-deleted` event that fires while the app is dead or
// locked is otherwise lost forever — the FCM locked path never touches the app DB, and no other
// sync surface signals deletions. Legacy clients retain their Unix-ms watermark response exactly.
// New clients opt into a hard-capped cursor by sending `continuation=1`, or directly request the
// durable ordering with `ledger=1`; subsequent pages send the opaque cursor. The cursor avoids both
// timestamp-tie overflow and JS precision loss.
const DELETED_MESSAGES_MAX = 500;
const DeletionCursorToken = z
    .string()
    .min(1)
    .max(DELETION_CURSOR_MAX_LENGTH)
    .refine(
        value => decodeDeletionCursor(value) !== null || decodeDeletionLedgerCursor(value) !== null,
        "invalid deletion continuation cursor"
    );
const GetDeletedMessagesInput = z
    .object({
        /**
         * Unix-ms watermark: return deletions strictly after this. 0 = everything the Mac still
         * has. Deliberately NOT `.int()`: `dateDeleted` on the wire is Apple nanos ÷ 1e6 and can be
         * fractional, and a client echoing it back verbatim must not be rejected. The handler floors
         * it, which only loosens the filter (boundary rows re-emit; nothing is ever skipped).
         */
        after: z.coerce.number().finite().min(0).optional(),
        /** Explicitly opt into the additive cursor response on the first page. */
        continuation: z.coerce.number().int().min(1).max(1).optional(),
        /** New clients request the durable observation-ledger ordering; old servers ignore it. */
        ledger: z.coerce.number().int().min(1).max(1).optional(),
        /** Opaque cursor returned by an earlier continuation response. */
        cursor: DeletionCursorToken.optional()
    })
    .superRefine((input, context) => {
        if (input.after === undefined && input.cursor === undefined) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["after"],
                message: "after or cursor is required"
            });
        }
    });
const MessageDeletedSchema = z
    .object({
        guid: z.string(),
        chatGuid: z.string().nullable(),
        dateDeleted: z.number().finite().nullable()
    })
    .strict();
const LegacyDeletedMessagesResult = z
    .object({
        deleted: z.array(MessageDeletedSchema)
    })
    .strict();
const ContinuedDeletedMessagesResult = z
    .object({
        deleted: z.array(MessageDeletedSchema).max(DELETED_MESSAGES_MAX),
        cursor: DeletionCursorToken,
        hasMore: z.boolean()
    })
    .strict();
const GetDeletedMessagesResult = z.union([LegacyDeletedMessagesResult, ContinuedDeletedMessagesResult]);

const APPLE_NANOS_PER_MILLISECOND = 1_000_000n;
const MAX_CURSOR_UNIX_MS = COCOA_EPOCH_UNIX_MS + Number(SQLITE_INT64_MAX / APPLE_NANOS_PER_MILLISECOND);

/** Translate a legacy whole-ms watermark into an exact first-page cursor without overflowing. */
function deletionContinuationFromAfter(after: number): DeletionContinuation {
    const wholeUnixMs = Math.floor(after);
    if (wholeUnixMs < COCOA_EPOCH_UNIX_MS) {
        // Valid recoverable rows use non-negative Apple dates and positive joined ROWIDs.
        return { deleteDate: 0n, messageRowId: 0n, chatRowId: 0n };
    }
    if (wholeUnixMs > MAX_CURSOR_UNIX_MS) {
        return {
            deleteDate: SQLITE_INT64_MAX,
            messageRowId: SQLITE_INT64_MAX,
            chatRowId: SQLITE_INT64_MAX
        };
    }
    return {
        deleteDate: (BigInt(wholeUnixMs) - BigInt(COCOA_EPOCH_UNIX_MS)) * APPLE_NANOS_PER_MILLISECOND,
        // `after` is strict. Max identities exclude every row exactly at this whole-ms boundary;
        // a fractional legacy watermark was floored, so later nanos inside the ms safely re-emit.
        messageRowId: SQLITE_INT64_MAX,
        chatRowId: SQLITE_INT64_MAX
    };
}

function exactAppleNanosToUnixMs(value: bigint): number | null {
    if (value === 0n) return null;
    const wholeMilliseconds = value / APPLE_NANOS_PER_MILLISECOND;
    const remainingNanoseconds = value % APPLE_NANOS_PER_MILLISECOND;
    return (
        COCOA_EPOCH_UNIX_MS +
        Number(wholeMilliseconds) +
        Number(remainingNanoseconds) / Number(APPLE_NANOS_PER_MILLISECOND)
    );
}
const HandleSchema = z
    .object({
        address: z.string(),
        country: z.string().nullable(),
        uncanonicalizedId: z.string().nullable(),
        service: z.string().nullable()
    })
    .strict();
const GetHandlesResult = z.object({ handles: z.array(HandleSchema) }).strict();
const AttachmentSchema = z
    .object({
        guid: z.string(),
        providerEpoch: z.string().refine(isRcsProviderEpoch).optional(),
        uti: z.string().nullable(),
        mimeType: z.string().nullable(),
        transferName: z.string().nullable(),
        totalBytes: z.number().finite().nullable(),
        isSticker: z.boolean(),
        hideAttachment: z.boolean(),
        height: z.number().finite().nullable(),
        width: z.number().finite().nullable(),
        emojiImageContentIdentifier: z.string().optional(),
        emojiImageShortDescription: z.string().optional()
    })
    .strict();
const GetMessageAttachmentsResult = z.object({ attachments: z.array(AttachmentSchema) }).strict();
const NullableFiniteNumber = z.number().finite().nullable();
const BoundedUtf8String = (maxBytes: number) =>
    z
        .string()
        .refine(
            value =>
                Buffer.byteLength(value, "utf8") <= maxBytes && Buffer.from(value, "utf8").toString("utf8") === value,
            `must be well-formed UTF-8 up to ${maxBytes} bytes`
        );
const MessageRevisionSchema = z
    .object({
        date: NullableFiniteNumber,
        text: BoundedUtf8String(MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES).nullable()
    })
    .strict();
const MessageSummaryInfoSchema = z
    .object({
        editedParts: z
            .record(
                z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX),
                z.array(MessageRevisionSchema).min(1).max(MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART)
            )
            .refine(
                value =>
                    Object.keys(value).length <= MESSAGE_PART_TOPOLOGY_MAX_PARTS &&
                    Object.values(value).reduce((total, revisions) => total + revisions.length, 0) <=
                        MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
                "edited part history exceeds aggregate bounds"
            )
            .optional(),
        retractedParts: z
            .array(z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX))
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(values => new Set(values).size === values.length, "retracted part indexes must be unique")
            .refine(
                values => values.every((value, position) => position === 0 || value > values[position - 1]!),
                "retracted part indexes must be strictly increasing"
            )
            .optional()
    })
    .strict();
const AttachmentGuidSchema = z
    .string()
    .min(1)
    .refine(
        value =>
            Buffer.byteLength(value, "utf8") <= MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES &&
            Buffer.from(value, "utf8").toString("utf8") === value,
        `must be well-formed UTF-8 up to ${MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES} bytes`
    );
const MessagePartTopologySchema = z
    .object({
        complete: z.boolean(),
        originalPartIndexes: z
            .array(z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX))
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(values => new Set(values).size === values.length, "original part indexes must be unique"),
        currentParts: z
            .array(
                z
                    .object({
                        index: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX),
                        kind: z.enum(["text", "attachment", "unknown"]),
                        attachmentGuids: z
                            .array(AttachmentGuidSchema)
                            .max(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP)
                            .refine(
                                values => new Set(values).size === values.length,
                                "part attachment GUIDs must be unique"
                            )
                            .optional()
                    })
                    .strict()
            )
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(
                parts => new Set(parts.map(part => part.index)).size === parts.length,
                "current part indexes must be unique"
            ),
        attachmentOwnership: z
            .array(
                z
                    .object({
                        attachmentGuid: AttachmentGuidSchema,
                        partIndex: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX)
                    })
                    .strict()
            )
            .max(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP)
            .refine(
                owners => new Set(owners.map(owner => owner.attachmentGuid)).size === owners.length,
                "attachment ownership GUIDs must be unique"
            )
    })
    .strict()
    .superRefine((topology, ctx) => {
        const totalCurrentAttachmentGuids = topology.currentParts.reduce(
            (total, part) => total + (part.attachmentGuids?.length ?? 0),
            0
        );
        if (totalCurrentAttachmentGuids > MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP) {
            ctx.addIssue({
                code: "custom",
                path: ["currentParts"],
                message: "aggregate current attachment GUIDs exceed ownership bounds"
            });
        }
        if (!topology.complete) return;

        const original = new Set(topology.originalPartIndexes);
        const owners = new Map(topology.attachmentOwnership.map(owner => [owner.attachmentGuid, owner.partIndex]));
        if (
            topology.originalPartIndexes.length === 0 ||
            topology.originalPartIndexes.some(
                (index, position) => position > 0 && index <= topology.originalPartIndexes[position - 1]!
            )
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["originalPartIndexes"],
                message: "complete original part indexes must be nonempty and strictly increasing"
            });
        }
        for (const [position, part] of topology.currentParts.entries()) {
            if (!original.has(part.index) || part.kind === "unknown") {
                ctx.addIssue({
                    code: "custom",
                    path: ["currentParts", position],
                    message: "complete current parts must be known members of the original set"
                });
            }
            if (
                (part.kind === "attachment" && (!part.attachmentGuids || part.attachmentGuids.length === 0)) ||
                (part.kind !== "attachment" && part.attachmentGuids !== undefined)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["currentParts", position, "attachmentGuids"],
                    message: "complete attachment GUIDs must be present exactly on attachment parts"
                });
            }
            for (const guid of part.attachmentGuids ?? []) {
                if (owners.get(guid) !== part.index) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["currentParts", position, "attachmentGuids"],
                        message: "complete current attachment GUIDs must have the same proven owner"
                    });
                }
            }
        }
        for (const [position, owner] of topology.attachmentOwnership.entries()) {
            if (!original.has(owner.partIndex)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["attachmentOwnership", position, "partIndex"],
                    message: "complete attachment owners must be original parts"
                });
            }
        }
    });
const UrlPreviewSchema = z
    .object({
        url: z.string().nullable(),
        originalUrl: z.string().nullable(),
        title: z.string().nullable(),
        summary: z.string().nullable(),
        siteName: z.string().nullable(),
        itemType: z.string().nullable(),
        imageUrl: z.string().nullable(),
        iconUrl: z.string().nullable(),
        videoUrl: z.string().nullable()
    })
    .strict();
const PayloadDataSchema = z.object({ urlData: z.array(UrlPreviewSchema) }).strict();
const RcsTempGuidSchema = z
    .string()
    .min(1)
    .max(RCS_TEMP_GUID_MAX_BYTES)
    .refine(
        value =>
            Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
            Buffer.from(value, "utf8").toString("utf8") === value,
        `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
    );
interface RcsAttemptCorrelatedMessage {
    tempGuid?: string;
    attemptGuid?: string;
    clientAttemptGeneration?: number;
    isFromMe: boolean;
}
function validateRcsAttemptCorrelation(message: RcsAttemptCorrelatedMessage, ctx: z.RefinementCtx): void {
    const correlationFieldCount = [message.tempGuid, message.attemptGuid, message.clientAttemptGeneration].filter(
        value => value !== undefined
    ).length;
    if (correlationFieldCount !== 0 && correlationFieldCount !== 3) {
        ctx.addIssue({
            code: "custom",
            path: ["tempGuid"],
            message: "RCS attempt correlation fields must be emitted together"
        });
    } else if (correlationFieldCount === 3 && !message.isFromMe) {
        ctx.addIssue({
            code: "custom",
            path: ["isFromMe"],
            message: "RCS attempt correlation is valid only on an outbound message"
        });
    }
}
// `get-chat-messages` never hydrates a message's `chats` field. Keeping that key out of this
// operation-specific schema avoids accepting a shape this endpoint cannot emit while still
// covering every presence-driven field produced by serializeMessage and the RCS mapper.
const ChatMessageBaseSchema = z
    .object({
        guid: z.string(),
        providerEpoch: z.string().refine(isRcsProviderEpoch).optional(),
        tempGuid: RcsTempGuidSchema.optional(),
        attemptGuid: z.string().uuid().max(RCS_ATTEMPT_GUID_MAX_CHARS).optional(),
        clientAttemptGeneration: z.number().int().min(1).max(RCS_CLIENT_ATTEMPT_GENERATION_MAX).optional(),
        originalROWID: NullableFiniteNumber,
        text: z.string().nullable(),
        attributedBody: MessageAttributedBodySchema.optional(),
        subject: z.string().nullable(),
        dateCreated: NullableFiniteNumber,
        dateRead: NullableFiniteNumber,
        dateDelivered: NullableFiniteNumber,
        dateEdited: NullableFiniteNumber,
        dateRetracted: NullableFiniteNumber,
        isFromMe: z.boolean(),
        isDelivered: z.boolean(),
        isRead: z.boolean(),
        isSent: z.boolean(),
        wasDeliveredQuietly: z.boolean(),
        didNotifyRecipient: z.boolean(),
        isAudioMessage: z.boolean(),
        itemType: NullableFiniteNumber,
        groupTitle: z.string().nullable(),
        groupActionType: NullableFiniteNumber,
        associatedMessageGuid: z.string().nullable(),
        associatedMessageType: z.string().nullable(),
        associatedMessageEmoji: z.string().nullable(),
        balloonBundleId: z.string().nullable(),
        expressiveSendStyleId: z.string().nullable(),
        threadOriginatorGuid: z.string().nullable(),
        threadOriginatorPart: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).nullable(),
        partCount: NullableFiniteNumber,
        messagePartTopology: MessagePartTopologySchema.optional(),
        messageSummaryInfo: MessageSummaryInfoSchema.optional(),
        isScheduled: z.boolean().optional(),
        payloadData: PayloadDataSchema.optional(),
        attachments: z.array(AttachmentSchema).optional(),
        handle: HandleSchema.nullable().optional()
    })
    .strict();

function validateMessageContentProjection(message: z.infer<typeof ChatMessageBaseSchema>, ctx: z.RefinementCtx): void {
    validateRcsAttemptCorrelation(message, ctx);
    const retractedParts = message.messageSummaryInfo?.retractedParts ?? [];
    const retractionEvidence = message.dateRetracted !== null || retractedParts.length > 0;
    if (retractionEvidence && message.attributedBody !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["attributedBody"],
            message: "retracted attributed body must be omitted"
        });
    }
    const topology = message.messagePartTopology;
    if (!topology) return;
    if (topology.complete) {
        const currentPartIndexes = new Set(topology.currentParts.map(part => part.index));
        const removedPartIndexes = topology.originalPartIndexes.filter(index => !currentPartIndexes.has(index));
        if (
            removedPartIndexes.length !== retractedParts.length ||
            removedPartIndexes.some(index => !retractedParts.includes(index))
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["messagePartTopology", "currentParts"],
                message: "complete current parts must exactly exclude the summarized retracted parts"
            });
        }

        const currentAttachmentGuids = topology.currentParts.flatMap(part => part.attachmentGuids ?? []);
        const emittedAttachmentGuids = message.attachments?.map(attachment => attachment.guid) ?? [];
        if (
            message.attachments === undefined ||
            new Set(currentAttachmentGuids).size !== currentAttachmentGuids.length ||
            new Set(emittedAttachmentGuids).size !== emittedAttachmentGuids.length ||
            currentAttachmentGuids.length !== emittedAttachmentGuids.length ||
            currentAttachmentGuids.some(guid => !emittedAttachmentGuids.includes(guid))
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["attachments"],
                message: "complete topology requires exactly the surviving hydrated attachments"
            });
        }
    }

    if (!retractionEvidence) return;
    if (message.subject !== null) {
        ctx.addIssue({ code: "custom", path: ["subject"], message: "retracted message subject must be cleared" });
    }
    if (message.payloadData !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["payloadData"],
            message: "retracted rich-link payload data must be omitted"
        });
    }

    const editedParts = message.messageSummaryInfo?.editedParts ?? {};
    if (!topology.complete) {
        if (message.text !== null || (message.attachments !== undefined && message.attachments.length > 0)) {
            ctx.addIssue({
                code: "custom",
                path: ["messagePartTopology"],
                message: "incomplete retraction topology must clear body and attachment content"
            });
        }
        if (Object.values(editedParts).some(revisions => revisions.some(revision => revision.text !== null))) {
            ctx.addIssue({
                code: "custom",
                path: ["messageSummaryInfo", "editedParts"],
                message: "incomplete retraction topology must clear revision text"
            });
        }
        return;
    }

    const currentPartIndexes = new Set(topology.currentParts.map(part => part.index));
    if (Object.keys(editedParts).some(partIndex => !currentPartIndexes.has(Number(partIndex)))) {
        ctx.addIssue({
            code: "custom",
            path: ["messageSummaryInfo", "editedParts"],
            message: "complete retraction topology may retain history only for surviving parts"
        });
    }
}

const ChatMessageSchema = ChatMessageBaseSchema.superRefine(validateMessageContentProjection);
const GetChatMessagesResult = z.object({ messages: z.array(ChatMessageSchema) }).strict();
const ChatSchema = z
    .object({
        guid: z.string(),
        providerEpoch: z.string().refine(isRcsProviderEpoch).optional(),
        chatIdentifier: z.string().nullable(),
        displayName: z.string().nullable(),
        style: NullableFiniteNumber,
        isArchived: z.boolean(),
        groupId: z.string().nullable(),
        participants: z.array(HandleSchema).optional(),
        lastMessage: ChatMessageSchema.nullable().optional(),
        backgroundChannelGuid: z.string().nullable().optional(),
        lastReadMessageTimestamp: NullableFiniteNumber.optional()
    })
    .strict();
const GetChatResult = z.object({ chat: ChatSchema }).strict();
const HydratedMessageBaseSchema = ChatMessageBaseSchema.extend({
    chats: z.array(ChatSchema).optional()
}).strict();
const HydratedMessageSchema = HydratedMessageBaseSchema.superRefine(validateMessageContentProjection);
const MessagePageResult = z.object({ messages: z.array(HydratedMessageSchema) }).strict();

const SEARCH_MESSAGES_DEFAULT_LIMIT = 100;
// Legacy multi-filter search. Keep its deployed v1 request shape intact; the additive bounded route
// below is the capability-gated contract used by Gator global search.
const SearchMessagesInput = z.object({
    text: z.string().optional(),
    chatGuid: z.string().optional(),
    /** Unix ms bounds. */
    before: z.coerce.number().int().min(0).optional(),
    after: z.coerce.number().int().min(0).optional(),
    fromMe: z.boolean().optional(),
    limit: z.coerce.number().int().min(1).max(QUERY_MESSAGES_MAX_LIMIT).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    sort: z.enum(["asc", "desc"]).optional(),
    with: z.union([z.string(), z.array(z.string())]).optional()
});

const BOUNDED_SEARCH_MESSAGES_LIMIT = 50;
const BOUNDED_SEARCH_MAX_TEXT_CODE_POINTS = 128;
const BoundedSearchText = z
    .string()
    // A supplementary-plane character uses two UTF-16 code units. This cheap pre-transform bound
    // still permits 128 of them while preventing normalization work over a near-1 MiB body.
    .max(256)
    .transform(value => value.normalize("NFC").trim())
    .refine(value => Array.from(value).length >= 2, "text must contain at least 2 characters")
    .refine(
        value => Array.from(value).length <= BOUNDED_SEARCH_MAX_TEXT_CODE_POINTS,
        `text must contain at most ${BOUNDED_SEARCH_MAX_TEXT_CODE_POINTS} characters`
    );
const BoundedSearchMessagesInput = z
    .object({
        text: BoundedSearchText,
        limit: z.coerce.number().int().min(1).max(BOUNDED_SEARCH_MESSAGES_LIMIT).optional()
    })
    .strict();
const BoundedSearchChatSchema = ChatSchema.extend({ guid: z.string().min(1) }).strict();
const BoundedSearchMessageSchema = HydratedMessageBaseSchema.extend({
    guid: z.string().min(1),
    chatGuid: z.string().min(1),
    chats: z.array(BoundedSearchChatSchema).length(1),
    handle: HandleSchema.nullable()
})
    .strict()
    .superRefine((message, context) => {
        validateRcsAttemptCorrelation(message, context);
        if (message.chatGuid !== message.chats[0]?.guid) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["chatGuid"],
                message: "search message and chat routing identity must match"
            });
        }
    });
const BoundedSearchMessagePageResult = z
    .object({ messages: z.array(BoundedSearchMessageSchema).max(BOUNDED_SEARCH_MESSAGES_LIMIT) })
    .strict();

/**
 * The narrow read surface the RCS merge needs from {@link RcsCacheStore} (Prompt 5) — kept
 * to just these three methods so it stays trivially fakeable in the unit tests.
 */
export interface RcsReadStore {
    listConversations(): RcsSidecarConversation[];
    getConversation(id: string): RcsSidecarConversation | undefined;
    listMessages(convId: string, limit?: number): RcsSidecarMessage[];
}

export interface ReadOperationDeps {
    chatReader: ChatReader;
    handleReader: HandleReader;
    attachmentReader: AttachmentReader;
    messageReader: MessageReader;
    /**
     * Deletion catch-up reader (R1). Optional: when absent — or when the reader is disabled
     * because this macOS lacks the Recently-Deleted table — `get-deleted-messages` returns an
     * empty list rather than erroring (invariant 5: readers degrade, never throw). Clients
     * should gate calls on the `supports_message_deleted` capability.
     */
    deletedMessageReader?: DeletedMessageReader;
    /** Durable config.db ordering for clients that explicitly send `ledger=1`. */
    deletionObservationStore?: DeletionObservationStore;
    deletionObservationCoordinator?: DeletionObservationCoordinator;
    messageState?: {
        providerEpoch(): string;
        readSnapshot<T>(read: () => T): T;
        /** Records pending source transitions so a reported sequence never precedes its answer. */
        observe(): void;
        authority(): { providerEpoch: string; ledgerEpoch: string; head: string };
        readPresence(guids: readonly string[]): MessagePresence[];
    };
    /**
     * The RCS read cache (Prompt 6). When absent OR {@link ReadOperationDeps.rcsEnabled}
     * returns false, RCS is ENTIRELY inert — every response is byte-identical to the
     * chat.db-only path (the frozen-contract no-regression guarantee).
     */
    rcsCacheStore?: RcsReadStore;
    /** Live `rcsEnabled` config gate. RCS rows are merged/served only when this returns true. */
    rcsEnabled?: () => boolean;
    /** Exact pairing epoch currently admitted by the process-local RCS identity gate. */
    rcsProviderEpoch?: () => string | undefined;
    /**
     * Fills image attachment pixel dimensions (height/width) from the file bytes. Optional: when
     * absent, attachments serialize with null dimensions — byte-identical to before (every existing
     * test that builds these deps without it keeps passing).
     */
    attachmentDimensions?: AttachmentDimensionService;
}

/** Capture the one cache instance used by a read when the live RCS gate is on. */
function activeRcsStore(deps: ReadOperationDeps): { store: RcsReadStore; providerEpoch: string } | undefined {
    const store = deps.rcsCacheStore;
    const providerEpoch = deps.rcsProviderEpoch?.();
    return store != null && (deps.rcsEnabled?.() ?? false) && isRcsProviderEpoch(providerEpoch)
        ? { store, providerEpoch }
        : undefined;
}

/** Resolve an RCS chat target without letting GUID casing select a different transport. */
function activeRcsTarget(
    deps: ReadOperationDeps,
    chatGuid: string
): { store: RcsReadStore; conversationId: string; providerEpoch: string } | undefined {
    if (!isRcsChatGuid(chatGuid)) return undefined;
    const active = activeRcsStore(deps);
    if (!active) return undefined;
    const conversationId = rcsConversationIdFromGuid(chatGuid, active.providerEpoch);
    return conversationId ? { ...active, conversationId } : undefined;
}

/**
 * Serialize a page of chat.db rows with the requested `with` hydration — the EXACT original
 * `get-chats` logic, extracted verbatim so the RCS-merge branch reuses it (and the no-RCS
 * path stays byte-identical). Absent hydration → bare `serializeChat`.
 */
function serializeChatPage(chats: Record<string, unknown>[], want: Set<string>, deps: ReadOperationDeps): ChatV1[] {
    if (want.size === 0) return chats.map(row => serializeChat(row));
    const rowIds = chats.map(c => Number(c["ROWID"]));
    const participants = want.has("participants") ? deps.chatReader.getParticipants(rowIds) : undefined;
    const lastMessages = want.has("lastMessage") ? deps.chatReader.getLastMessages(rowIds) : undefined;
    return chats.map(row => {
        const rowId = Number(row["ROWID"]);
        const extra: ChatExtra = {};
        if (participants) extra.participants = participants.get(rowId) ?? [];
        if (lastMessages) extra.lastMessage = lastMessages.get(rowId);
        return serializeChat(row, extra);
    });
}

/**
 * Map one cached RCS conversation → `ChatV1`, honoring the same `with` tokens `get-chats`
 * acts on: `participants` hydrates the participant handles, `lastMessage` attaches the
 * newest cached message (mapped to `MessageV1`) — matching the iMessage hydration shape.
 * `want` tokens are matched case-sensitively for get-chats (`participants`/`lastMessage`)
 * and lower-cased for get-chat (`participants`/`lastmessage`); pass whichever the caller uses.
 */
function serializeRcsChat(
    conv: RcsSidecarConversation,
    store: RcsReadStore,
    providerEpoch: string,
    wantParticipants: boolean,
    wantLastMessage: boolean
): ChatV1 {
    const chat = mapRcsConversationToChat(conv, providerEpoch, { withParticipants: wantParticipants });
    if (wantLastMessage) {
        const recent = store.listMessages(conv.conversationID, 1); // oldest→newest, so the newest is last
        const last = recent.length > 0 ? recent[recent.length - 1] : undefined;
        chat.lastMessage = last ? mapRcsMessageToMessageV1(last, providerEpoch) : null;
    }
    return chat;
}

/**
 * Normalize the chat-messages `with` param (a comma-string from the app, or an array)
 * into a Set of trimmed, non-empty tokens. Unknown tokens are kept but ignored by the
 * handler. Absent input yields an empty Set (no hydration).
 */
function wantSet(value: string | string[] | undefined): Set<string> {
    if (value === undefined) return new Set();
    const tokens = Array.isArray(value) ? value : value.split(",");
    return new Set(tokens.map(t => t.trim()).filter(t => t.length > 0));
}

/**
 * Compute image pixel dimensions for a page's batched attachments (keyed by message guid),
 * returning a GUID → dimensions map to thread into serializeMessage. Undefined when there are no
 * attachments or no dimension service is wired — callers then stay byte-identical to before.
 */
async function resolveDimensions(
    deps: ReadOperationDeps,
    attsByGuid: Map<string, Record<string, unknown>[]> | undefined
): Promise<Map<string, AttachmentDimensions> | undefined> {
    if (!attsByGuid || !deps.attachmentDimensions) return undefined;
    const allRows = [...attsByGuid.values()].flat();
    return deps.attachmentDimensions.dimensionsFor(allRows);
}

/**
 * Migrated chat/message read operations — the legacy `get-chats` and
 * `get-chat-messages` socket/REST handlers, now defined once on the Phase 4 layer
 * and served on both transports. Rows come from the read-only chat.db reader and go
 * through the wire-compatible serializers. Adding the rest of the ~37 legacy
 * handlers is the same shape: read -> serialize -> defineContractOperation.
 */
export function buildReadOperations(deps: ReadOperationDeps): Operation[] {
    const deletionObservations = deps.deletionObservationCoordinator ?? (deps.deletionObservationStore
        ? new DeletionObservationCoordinator(deps.deletedMessageReader, deps.deletionObservationStore)
        : undefined);
    const queryChatsContract = AdminDashboardOperations.queryChats;
    return [
        defineContractOperation({
            name: "get-message-state-presence", method: "POST", path: "/api/v1/sync/message-state/presence",
            auth: true, restOnly: true, rejectHttpQuery: true,
            input: z.object({
                version: z.literal(1), provider: z.literal("imessage"), providerEpoch: z.string().uuid(),
                guids: z.array(MessageStateIdentity).min(1).max(MESSAGE_STATE_PRESENCE_LIMIT)
                    .refine(guids => new Set(guids).size === guids.length, "message GUIDs must be distinct")
            }).strict(),
            outputSchema: z.object({
                version: z.literal(1), provider: z.literal("imessage"),
                providerEpoch: z.string().uuid(), ledgerEpoch: z.string().uuid(), sequence: MessageStateSequence,
                results: z.array(z.discriminatedUnion("state", [
                    z.object({ guid: MessageStateIdentity, state: z.literal("active"), chatGuid: MessageStateIdentity }).strict(),
                    z.object({ guid: MessageStateIdentity, state: z.literal("absent") }).strict(),
                    z.object({ guid: MessageStateIdentity, state: z.literal("ambiguous") }).strict()
                ])).max(MESSAGE_STATE_PRESENCE_LIMIT)
            }).strict(),
            errors: MESSAGE_STATE_ERRORS,
            summary: "Name each message active in exactly one chat, absent, or ambiguous at a ledger position",
            handler: (_context, input) => {
                const state = deps.messageState;
                if (!state) throw new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
                // Observe first and read the head before the source, so every answer is at least as
                // new as the reported sequence and any later transition outranks it.
                state.observe();
                const authority = state.authority();
                const repairRequired = () =>
                    new MessageStateError(409, "repair_required", "message state requires provider-scoped repair");
                if (authority.providerEpoch !== input.providerEpoch) throw repairRequired();
                const results = state.readSnapshot(() => {
                    if (state.providerEpoch() !== input.providerEpoch) throw repairRequired();
                    return state.readPresence(input.guids);
                });
                return {
                    version: 1 as const, provider: "imessage" as const, providerEpoch: authority.providerEpoch,
                    ledgerEpoch: authority.ledgerEpoch, sequence: authority.head, results
                };
            }
        }),
        defineContractOperation({
            name: "get-message-state-message", method: "POST", path: "/api/v1/sync/message-state/message",
            auth: true, restOnly: true, rejectHttpQuery: true,
            input: z.object({
                version: z.literal(1), provider: z.literal("imessage"), providerEpoch: z.string().uuid(),
                guid: z.string().min(1).max(8192).refine(value => Buffer.byteLength(value, "utf8") <= 8192)
            }).strict(),
            outputSchema: z.object({ message: HydratedMessageSchema }).strict(),
            errors: MESSAGE_STATE_ERRORS,
            summary: "Hydrate one positively active message after a restoration transition",
            handler: (_context, input) => {
                const state = deps.messageState;
                if (!state) throw new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
                return state.readSnapshot(() => {
                    if (state.providerEpoch() !== input.providerEpoch) {
                        throw new MessageStateError(409, "repair_required", "message state requires provider-scoped repair");
                    }
                    let row: Record<string, unknown> | undefined;
                    try {
                        row = deps.messageReader.byUniqueGuid(input.guid);
                    } catch {
                        // An ambiguous source identity or failed read cannot prove restoration.
                        throw new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
                    }
                    if (!row) throw new NotFoundError("active message was not found");
                    const chats = deps.chatReader.getChatsForMessages([Number(row["ROWID"])]).get(Number(row["ROWID"])) ?? [];
                    const activeChats = chats.filter(chat => typeof chat["guid"] === "string" &&
                        deps.chatReader.hasMessageInChat(chat["guid"], input.guid));
                    if (activeChats.length === 0) throw new NotFoundError("active message was not found");
                    if (activeChats.length !== 1) {
                        throw new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
                    }
                    const handle = deps.handleReader.getHandlesByRowIds([Number(row["handle_id"])]).get(Number(row["handle_id"])) ?? null;
                    const attachments = deps.attachmentReader.getMessageAttachments(input.guid);
                    return { message: serializeMessage(row, { chats: activeChats, handle, attachments }) };
                });
            }
        }),
        defineContractOperation({
            ...queryChatsContract,
            auth: true,
            input: queryChatsContract.inputSchema,
            outputSchema: queryChatsContract.outputSchema,
            examples: [
                {
                    name: "chat-page",
                    input: { limit: 25, offset: 0 },
                    output: {
                        chats: [
                            {
                                guid: "iMessage;-;+15551234567",
                                chatIdentifier: "+15551234567",
                                displayName: "Example Chat",
                                style: 45,
                                isArchived: false,
                                groupId: null
                            }
                        ]
                    }
                }
            ],
            summary: "List chats",
            handler: (_ctx, input) => {
                const want = new Set(input.with ?? []);
                const activeRcs = _ctx.repairSnapshotProvider === "imessage" ? undefined : activeRcsStore(deps);

                // No RCS (disabled or unwired) → the original path, byte-identical to before.
                if (!activeRcs) {
                    return {
                        chats: serializeChatPage(
                            deps.chatReader.getChats({ limit: input.limit, offset: input.offset }),
                            want,
                            deps
                        )
                    };
                }

                // RCS active: merge cached RCS conversations (most-recent-first) AHEAD of the
                // chat.db list (ROWID-desc — the reader's native order) and apply the op's
                // limit/offset over the COMBINED list. The chat.db page is fetched with the
                // FRONT window (offset 0, limit = offset+limit) so slicing [offset, offset+limit]
                // over `[...rcs, ...imessage]` reproduces the EXACT page the no-RCS path returns
                // when the RCS store is empty (byte-identical; asserted in the regression test).
                const reqOffset = input.offset ?? 0;
                const effectiveLimit = input.limit ?? DEFAULT_LIST_PAGE_LIMIT;
                if (!hasSafePaginationWindow({ limit: effectiveLimit, offset: reqOffset })) return { chats: [] };
                const window = reqOffset + effectiveLimit;
                const imChats = serializeChatPage(deps.chatReader.getChats({ limit: window, offset: 0 }), want, deps);
                const wantParticipants = want.has("participants");
                const wantLastMessage = want.has("lastMessage");
                const rcsChats = activeRcs.store
                    .listConversations()
                    .map(conv =>
                        serializeRcsChat(
                            conv,
                            activeRcs.store,
                            activeRcs.providerEpoch,
                            wantParticipants,
                            wantLastMessage
                        )
                    );
                return { chats: [...rcsChats, ...imChats].slice(reqOffset, window) };
            }
        }),
        defineContractOperation({
            name: "get-chat",
            method: "GET",
            path: "/api/v1/chat/:guid",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                with: z.union([z.string(), z.array(z.string())]).optional()
            }),
            outputSchema: GetChatResult,
            examples: [
                {
                    name: "chat-with-participant",
                    input: { guid: "iMessage;-;+15551234567", with: ["participants"] },
                    output: {
                        chat: {
                            guid: "iMessage;-;+15551234567",
                            chatIdentifier: "+15551234567",
                            displayName: "Example Chat",
                            style: 45,
                            isArchived: false,
                            groupId: null,
                            participants: [
                                {
                                    address: "+15551234567",
                                    country: "US",
                                    uncanonicalizedId: null,
                                    service: "iMessage"
                                }
                            ]
                        }
                    }
                }
            ],
            errors: [
                {
                    status: 404,
                    description: "No chat has the requested guid.",
                    retryable: false,
                    exampleMessage: "no chat with guid iMessage;-;+15551234567"
                }
            ],
            summary: "Get a single chat by guid (optionally with participants / lastMessage)",
            handler: (_ctx, input) => {
                // A current epoch-qualified RCS guid is served from the cache while the bridge is
                // active. Legacy/stale guids fall through to chat.db and remain non-authoritative.
                const rcsTarget = activeRcsTarget(deps, input.guid);
                if (rcsTarget) {
                    const conv = rcsTarget.store.getConversation(rcsTarget.conversationId);
                    if (!conv) throw new NotFoundError(`no chat with guid ${input.guid}`);
                    const want = new Set([...wantSet(input.with)].map(t => t.toLowerCase()));
                    // Single-chat reads always carry participants (mirrors withParticipters:true
                    // in the plan); lastMessage is opt-in via the app's lowercased `lastmessage`.
                    return {
                        chat: serializeRcsChat(
                            conv,
                            rcsTarget.store,
                            rcsTarget.providerEpoch,
                            true,
                            want.has("lastmessage")
                        )
                    };
                }

                const row = deps.chatReader.getChatByGuid(input.guid);
                if (!row) throw new NotFoundError(`no chat with guid ${input.guid}`);
                // Tokens are lowercased so the app's "lastmessage" matches getLastMessages.
                const want = new Set([...wantSet(input.with)].map(t => t.toLowerCase()));
                const rowId = Number(row["ROWID"]);
                const extra: ChatExtra = {};
                if (want.has("participants")) {
                    extra.participants = deps.chatReader.getParticipants([rowId]).get(rowId) ?? [];
                }
                if (want.has("lastmessage")) {
                    extra.lastMessage = deps.chatReader.getLastMessages([rowId]).get(rowId);
                }
                return { chat: serializeChat(row, extra) };
            }
        }),
        defineContractOperation({
            name: "get-chat-messages",
            method: "GET",
            path: "/api/v1/chat/:guid/message",
            auth: true,
            input: GetChatMessagesInput,
            outputSchema: GetChatMessagesResult,
            examples: [
                {
                    name: "chat-message-page",
                    input: { guid: "iMessage;-;+15551234567" },
                    output: {
                        messages: [
                            {
                                guid: "message-guid-1",
                                originalROWID: 1,
                                text: "Hello",
                                subject: null,
                                dateCreated: 1_800_000_000_000,
                                dateRead: null,
                                dateDelivered: null,
                                dateEdited: null,
                                dateRetracted: null,
                                isFromMe: false,
                                isDelivered: true,
                                isRead: false,
                                isSent: false,
                                wasDeliveredQuietly: false,
                                didNotifyRecipient: false,
                                isAudioMessage: false,
                                itemType: 0,
                                groupTitle: null,
                                groupActionType: null,
                                associatedMessageGuid: null,
                                associatedMessageType: null,
                                associatedMessageEmoji: null,
                                balloonBundleId: null,
                                expressiveSendStyleId: null,
                                threadOriginatorGuid: null,
                                threadOriginatorPart: null,
                                partCount: null
                            }
                        ]
                    }
                }
            ],
            summary: "Messages in a chat (newest first)",
            handler: async (_ctx, input) => {
                if (_ctx.repairSnapshotProvider === "imessage" && isRcsChatGuid(input.guid)) {
                    throw new NotFoundError("chat is outside the repair provider");
                }
                // A current epoch-qualified RCS chat is served from the cache. `listMessages` returns
                // oldest→newest; we reverse to honor the op's newest-first contract and apply
                // limit/offset over that reversed window. The mapped `MessageV1` always carries
                // its attachments + sender handle, so the `with` param is a no-op here (the app
                // gets media/sender regardless — a superset of what `with` would opt into).
                const rcsTarget = activeRcsTarget(deps, input.guid);
                if (rcsTarget) {
                    const off = input.offset ?? 0;
                    const effectiveLimit = input.limit ?? DEFAULT_CHAT_MESSAGE_PAGE_LIMIT;
                    if (!hasSafePaginationWindow({ limit: effectiveLimit, offset: off })) return { messages: [] };
                    const window = off + effectiveLimit;
                    const rows = rcsTarget.store.listMessages(rcsTarget.conversationId, window);
                    const newestFirst = rows.slice().reverse();
                    return {
                        messages: newestFirst
                            .slice(off, window)
                            .map(m => mapRcsMessageToMessageV1(m, rcsTarget.providerEpoch))
                    };
                }

                const messages = deps.chatReader.getChatMessages({
                    chatGuid: input.guid,
                    limit: input.limit,
                    offset: input.offset
                });

                const want = wantSet(input.with);
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");
                // No hydration requested → byte-identical to before (bare serializeMessage).
                if (!wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                // Batch-fetch the page's sender handles (so a group message carries its sender —
                // matches query-messages; without this the app's chat-open backfill stores a null
                // handle and renders every sender as an unknown "?" avatar).
                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(
                            messages.map(row => Number(row["handle_id"])).filter(id => Number.isFinite(id) && id > 0)
                        )
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }
                // Batch-fetch this page's attachments in one query, keyed by message guid.
                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);
                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineContractOperation({
            name: "query-messages",
            method: "POST",
            path: "/api/v1/message/query",
            auth: true,
            input: QueryMessagesInput,
            outputSchema: MessagePageResult,
            examples: [
                {
                    name: "incremental-message-page",
                    input: { afterRowId: 40, limit: 100 },
                    output: {
                        messages: [
                            {
                                guid: "message-guid-41",
                                originalROWID: 41,
                                text: "Hello",
                                subject: null,
                                dateCreated: 1_800_000_000_000,
                                dateRead: null,
                                dateDelivered: null,
                                dateEdited: null,
                                dateRetracted: null,
                                isFromMe: false,
                                isDelivered: true,
                                isRead: false,
                                isSent: false,
                                wasDeliveredQuietly: false,
                                didNotifyRecipient: false,
                                isAudioMessage: false,
                                itemType: 0,
                                groupTitle: null,
                                groupActionType: null,
                                associatedMessageGuid: null,
                                associatedMessageType: null,
                                associatedMessageEmoji: null,
                                balloonBundleId: null,
                                expressiveSendStyleId: null,
                                threadOriginatorGuid: null,
                                threadOriginatorPart: null,
                                partCount: null
                            }
                        ]
                    }
                }
            ],
            summary: "Global incremental message query (oldest-first, after a cursor)",
            // DELIBERATELY NOT merged with RCS. This is the app's incremental-sync cursor
            // endpoint: it pages the chat.db message table by `afterRowId` (a chat.db ROWID) or
            // the Cocoa-epoch timestamp, and the app advances its global cursor by
            // MAX(originalROWID) of each page. RCS rows have `originalROWID: null` (no chat.db
            // ROWID) and live in a separate cache keyed by string IDs — interleaving them would
            // either need a synthetic ROWID that collides with real chat.db ROWIDs (corrupting
            // the app's cursor) or timestamp-only paging that risks re-delivery/skips. RCS chats
            // are instead served through get-chats + get-chat-messages, and realtime RCS delivery
            // already rides the socket/FCM fanout (Prompt 5). So this handler stays byte-identical.
            handler: async (_ctx, input) => {
                const limit = Math.min(input.limit ?? QUERY_MESSAGES_MAX_LIMIT, QUERY_MESSAGES_MAX_LIMIT);
                // ROWID cursor preferred; fall back to the app's Unix-ms cursor (either key).
                const afterTimestamp = input.after ?? input.afterTimestamp;
                const messages = deps.messageReader.queryAfter({
                    afterRowId: input.afterRowId,
                    afterTimestamp,
                    limit
                });

                const want = wantSet(input.with);
                const wantChats = want.has("chats");
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");

                // No hydration requested → byte-identical bare serializeMessage per row.
                if (!wantChats && !wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                // Batch-fetch only what's asked for, for this page, keyed for re-attachment.
                const rowIds = messages.map(row => Number(row["ROWID"]));
                const chatsByMsg = wantChats ? deps.chatReader.getChatsForMessages(rowIds) : undefined;

                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(
                            messages.map(row => Number(row["handle_id"])).filter(id => Number.isFinite(id) && id > 0)
                        )
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }

                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);

                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (chatsByMsg) extra.chats = chatsByMsg.get(Number(row["ROWID"])) ?? [];
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineContractOperation({
            name: "search-messages",
            method: "POST",
            path: "/api/v1/message/search",
            auth: true,
            input: SearchMessagesInput,
            outputSchema: MessagePageResult,
            examples: [
                {
                    name: "filtered-message-page",
                    input: { text: "meeting", limit: 25, offset: 0, sort: "desc" },
                    output: {
                        messages: [
                            {
                                guid: "message-guid-42",
                                originalROWID: 42,
                                text: "Meeting at 3",
                                subject: null,
                                dateCreated: 1_800_000_000_000,
                                dateRead: null,
                                dateDelivered: null,
                                dateEdited: null,
                                dateRetracted: null,
                                isFromMe: false,
                                isDelivered: true,
                                isRead: false,
                                isSent: false,
                                wasDeliveredQuietly: false,
                                didNotifyRecipient: false,
                                isAudioMessage: false,
                                itemType: 0,
                                groupTitle: null,
                                groupActionType: null,
                                associatedMessageGuid: null,
                                associatedMessageType: null,
                                associatedMessageEmoji: null,
                                balloonBundleId: null,
                                expressiveSendStyleId: null,
                                threadOriginatorGuid: null,
                                threadOriginatorPart: null,
                                partCount: null
                            }
                        ]
                    }
                }
            ],
            summary: "Search messages by text / chat / sender / time (newest-first)",
            handler: async (_ctx, input) => {
                const limit = Math.min(input.limit ?? SEARCH_MESSAGES_DEFAULT_LIMIT, QUERY_MESSAGES_MAX_LIMIT);
                const messages = deps.messageReader.search({
                    text: input.text,
                    chatGuid: input.chatGuid,
                    before: input.before,
                    after: input.after,
                    fromMe: input.fromMe,
                    limit,
                    offset: input.offset,
                    sort: input.sort
                });

                const want = wantSet(input.with);
                const wantChats = want.has("chats");
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");
                if (!wantChats && !wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                const rowIds = messages.map(row => Number(row["ROWID"]));
                const chatsByMsg = wantChats ? deps.chatReader.getChatsForMessages(rowIds) : undefined;
                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(
                            messages.map(row => Number(row["handle_id"])).filter(id => Number.isFinite(id) && id > 0)
                        )
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }
                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);

                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (chatsByMsg) extra.chats = chatsByMsg.get(Number(row["ROWID"])) ?? [];
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineContractOperation({
            name: "search-messages-bounded",
            method: "POST",
            path: "/api/v1/message/search/bounded",
            auth: true,
            input: BoundedSearchMessagesInput,
            outputSchema: BoundedSearchMessagePageResult,
            examples: [
                {
                    name: "bounded-message-search",
                    input: { text: "meeting", limit: 50 },
                    output: {
                        messages: [
                            {
                                guid: "message-guid-42",
                                chatGuid: "iMessage;-;+15551234567",
                                originalROWID: 42,
                                text: "Meeting at 3",
                                subject: null,
                                dateCreated: 1_800_000_000_000,
                                dateRead: null,
                                dateDelivered: null,
                                dateEdited: null,
                                dateRetracted: null,
                                isFromMe: false,
                                isDelivered: true,
                                isRead: false,
                                isSent: false,
                                wasDeliveredQuietly: false,
                                didNotifyRecipient: false,
                                isAudioMessage: false,
                                itemType: 0,
                                groupTitle: null,
                                groupActionType: null,
                                associatedMessageGuid: null,
                                associatedMessageType: null,
                                associatedMessageEmoji: null,
                                balloonBundleId: null,
                                expressiveSendStyleId: null,
                                threadOriginatorGuid: null,
                                threadOriginatorPart: null,
                                partCount: null,
                                chats: [
                                    {
                                        guid: "iMessage;-;+15551234567",
                                        chatIdentifier: "+15551234567",
                                        displayName: null,
                                        style: 45,
                                        isArchived: false,
                                        groupId: null
                                    }
                                ],
                                handle: null
                            }
                        ]
                    }
                }
            ],
            summary: "Bounded message text search with mandatory chat routing (newest-first)",
            handler: (_ctx, input) => {
                const messages = deps.messageReader.searchBoundedText(
                    input.text,
                    input.limit ?? BOUNDED_SEARCH_MESSAGES_LIMIT
                );
                const rowIds = messages.map(row => Number(row["ROWID"]));
                const chatsByMsg = deps.chatReader.getChatsForMessages(rowIds);
                const handleIds = [
                    ...new Set(
                        messages.map(row => Number(row["handle_id"])).filter(id => Number.isFinite(id) && id > 0)
                    )
                ];
                const handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);

                return {
                    messages: messages.flatMap(row => {
                        // Match ordinary sync/fanout's lowest-ROWID canonical chat. Search emits
                        // one explicit owner, not every membership, so installed clients cannot
                        // mistake legitimate multi-chat rows for conflicting routing identities.
                        const chat = (chatsByMsg.get(Number(row["ROWID"])) ?? []).find(
                            chat => typeof chat["guid"] === "string" && chat["guid"].length > 0
                        );
                        // A chat may disappear between the search and hydration reads.
                        if (!chat) return [];
                        const serialized = serializeMessage(row, {
                            chats: [chat],
                            handle: handlesByRowId.get(Number(row["handle_id"])) ?? null
                        });
                        const chatGuid = serialized.chats?.[0]?.guid;
                        if (!chatGuid) return [];
                        return [
                            {
                                ...serialized,
                                chatGuid,
                                chats: serialized.chats ?? [],
                                handle: serialized.handle ?? null
                            }
                        ];
                    })
                };
            }
        }),
        defineContractOperation({
            name: "get-deleted-messages",
            method: "GET",
            path: "/api/v1/message/deleted",
            auth: true,
            input: GetDeletedMessagesInput,
            outputSchema: GetDeletedMessagesResult,
            examples: [
                {
                    name: "legacy-deletion-page",
                    input: { after: 0 },
                    output: {
                        deleted: [
                            {
                                guid: "message-guid-1",
                                chatGuid: "iMessage;-;+15551234567",
                                dateDeleted: 1_800_000_000_000.5
                            }
                        ]
                    }
                },
                {
                    name: "continued-deletion-page",
                    input: { after: 0, continuation: 1 },
                    output: {
                        deleted: [],
                        cursor: encodeDeletionCursor({ deleteDate: 0n, messageRowId: 0n, chatRowId: 0n }),
                        hasMore: false
                    }
                }
            ],
            summary: "Deletions since a watermark, with optional lossless cursor continuation",
            // Same wire DTO as the `message-deleted` event (MessageDeletedV1), so the app applies
            // both through one code path. The legacy branch remains byte-for-byte compatible. The
            // opt-in branch returns a durable exact cursor on every response, including empty and
            // terminal pages; only `hasMore` tells a client whether to continue immediately.
            handler: (_ctx, input) => {
                const reader = deps.deletedMessageReader;
                const wantsContinuation = input.cursor !== undefined || input.continuation === 1 || input.ledger === 1;

                if (!wantsContinuation) {
                    // The schema guarantees `after` in this branch. Keep the established soft-tie
                    // expansion and exact response shape for every deployed legacy client.
                    const afterNanos = unixMsToAppleNanos(Math.floor(input.after!));
                    const rows =
                        !reader || !reader.enabled ? [] : reader.readAfterMark(afterNanos, DELETED_MESSAGES_MAX).rows;
                    const response: MessageDeletedPageV1 = {
                        deleted: rows.map(r => ({
                            guid: r.guid,
                            chatGuid: r.chatGuid,
                            dateDeleted: appleDateToUnixMs(r.deleteDate, "nanoseconds")
                        }))
                    };
                    return response;
                }

                const ledgerCursor = input.cursor ? decodeDeletionLedgerCursor(input.cursor) : null;
                const wantsLedger = input.ledger === 1 || ledgerCursor !== null;
                if (wantsLedger && deletionObservations) {
                    // Every new/reset v2 stream replays retained observations from zero. The server
                    // has no trusted per-client delivery record that could distinguish an old row
                    // already applied from an older-timestamp row that appeared late. App-side
                    // tombstones are idempotent, so replay is the only lossless establishment.
                    const page = deletionObservations.readPage(ledgerCursor, DELETED_MESSAGES_MAX);
                    const response: MessageDeletedPageV1 = {
                        deleted: page.rows.map(row => ({
                            guid: row.guid,
                            chatGuid: row.chatGuid,
                            dateDeleted: exactAppleNanosToUnixMs(row.deleteDate)
                        })),
                        cursor: encodeDeletionLedgerCursor(page.checkpoint),
                        hasMore: page.hasMore
                    };
                    return response;
                }
                if (ledgerCursor !== null) {
                    // Production always composes the store. Refuse to reinterpret a durable v2
                    // sequence as a v1 source tuple in a reduced/test embedding.
                    throw new Error("deletion observation store is unavailable");
                }

                // Input validation already proved a supplied token decodes. When no token exists,
                // this is the first opted-in page and `after` provides its backward-compatible base.
                const start = input.cursor
                    ? decodeDeletionCursor(input.cursor)!
                    : deletionContinuationFromAfter(input.after!);
                const page =
                    !reader || !reader.enabled
                        ? { rows: [], cursor: start, hasMore: false }
                        : reader.readPageAfter(start, DELETED_MESSAGES_MAX);
                const response: MessageDeletedPageV1 = {
                    deleted: page.rows.map(r => ({
                        guid: r.guid,
                        chatGuid: r.chatGuid,
                        dateDeleted: appleDateToUnixMs(r.deleteDate, "nanoseconds")
                    })),
                    cursor: encodeDeletionCursor(page.cursor),
                    hasMore: page.hasMore
                };
                return response;
            }
        }),
        defineContractOperation({
            name: "get-handles",
            method: "POST",
            path: "/api/v1/handle/query",
            auth: true,
            input: GetHandlesInput,
            outputSchema: GetHandlesResult,
            examples: [
                {
                    name: "handle-page",
                    input: {},
                    output: {
                        handles: [
                            {
                                address: "+15551234567",
                                country: "US",
                                uncanonicalizedId: null,
                                service: "iMessage"
                            }
                        ]
                    }
                }
            ],
            summary: "List handles (addresses)",
            handler: (_ctx, input) => {
                const activeRcs = activeRcsStore(deps);
                // No RCS → original path, byte-identical.
                if (!activeRcs) {
                    return {
                        handles: deps.handleReader
                            .getHandles({ limit: input.limit, offset: input.offset })
                            .map(serializeHandle)
                    };
                }
                // RCS active: append RCS participant addresses as HandleV1{service:"RCS"},
                // deduped against the iMessage handles by address, honoring limit/offset over the
                // combined list (same front-window trick as get-chats → byte-identical when the
                // RCS store is empty). TODO: dedup is against the fetched page only; a shared
                // address that lives outside the requested window could double — harmless here
                // because the app fetches all handles in one large-limit call.
                const reqOffset = input.offset ?? 0;
                const effectiveLimit = input.limit ?? DEFAULT_LIST_PAGE_LIMIT;
                if (!hasSafePaginationWindow({ limit: effectiveLimit, offset: reqOffset })) return { handles: [] };
                const window = reqOffset + effectiveLimit;
                const imHandles = deps.handleReader.getHandles({ limit: window, offset: 0 }).map(serializeHandle);
                const seen = new Set(imHandles.map(h => h.address));
                const rcsAddrs = new Set<string>();
                for (const conv of activeRcs.store.listConversations()) {
                    for (const addr of conv.participants) if (addr) rcsAddrs.add(addr);
                }
                const rcsHandles = [...rcsAddrs].filter(a => !seen.has(a)).map(rcsHandle);
                return { handles: [...imHandles, ...rcsHandles].slice(reqOffset, window) };
            }
        }),
        defineContractOperation({
            name: "get-message-attachments",
            method: "GET",
            path: "/api/v1/message/:guid/attachment",
            auth: true,
            input: GetAttachmentsInput,
            outputSchema: GetMessageAttachmentsResult,
            examples: [
                {
                    name: "attachment-metadata",
                    input: { guid: "message-guid-1" },
                    output: {
                        attachments: [
                            {
                                guid: "attachment-guid-1",
                                uti: "public.png",
                                mimeType: "image/png",
                                transferName: "photo.png",
                                totalBytes: 4096,
                                isSticker: false,
                                hideAttachment: false,
                                height: 1080,
                                width: 1920
                            }
                        ]
                    }
                }
            ],
            summary: "Attachment metadata for a message",
            handler: async (_ctx, input) => {
                const rows = deps.attachmentReader.getMessageAttachments(input.guid);
                const dims = deps.attachmentDimensions
                    ? await deps.attachmentDimensions.dimensionsFor(rows)
                    : undefined;
                return { attachments: rows.map(row => serializeAttachment(row, dims?.get(String(row["guid"])))) };
            }
        })
    ];
}
