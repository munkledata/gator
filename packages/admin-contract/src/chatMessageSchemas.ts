import { z } from "zod";
import {
    MESSAGE_ATTRIBUTED_BODY_MAX_RUNS,
    MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES,
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES,
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES,
    type AttachmentV1,
    type ChatV1,
    type HandleV1,
    type MessageV1
} from "@bluebubbles/protocol";
import { isCanonicalRcsProviderEpoch } from "./routes";

/**
 * The handle, attachment, message and chat schemas that check phone read responses: bbd's chat,
 * message, handle and attachment read routes and `get-chats` all use these. Phones receive the
 * schema's parsed value, so each object's key order and strict mode decide the exact JSON they get;
 * keep both when adding a field. The text checks use TextEncoder rather than Node's Buffer so this
 * package stays usable in the browser dashboard.
 */
export const HandleSchema = z
    .object({
        address: z.string(),
        country: z.string().nullable(),
        uncanonicalizedId: z.string().nullable(),
        service: z.string().nullable()
    })
    .strict();

const RcsProviderEpochSchema = z
    .string()
    .regex(/^gpe1_[A-Za-z0-9_-]{43}$/u)
    .refine(isCanonicalRcsProviderEpoch, "must be a canonical RCS provider epoch");

export const AttachmentSchema = z
    .object({
        guid: z.string(),
        providerEpoch: RcsProviderEpochSchema.optional(),
        uti: z.string().nullable(),
        mimeType: z.string().nullable(),
        transferName: z.string().nullable(),
        totalBytes: z.number().finite().nullable(),
        isSticker: z.boolean(),
        hideAttachment: z.boolean(),
        height: z.number().finite().nullable(),
        width: z.number().finite().nullable(),
        emojiImageContentIdentifier: z.string().optional(),
        emojiImageShortDescription: z.string().optional(),
        hasLivePhoto: z.literal(true).optional()
    })
    .strict();

const NullableFiniteNumber = z.number().finite().nullable();
// The UTF-8 round-trip checks below need the decoder to keep a leading U+FEFF (byte order mark).
// A default TextDecoder drops it, so valid text starting with one would fail its whole page.
const UTF8_ROUND_TRIP_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const BoundedUtf8String = (maxBytes: number) =>
    z.string().refine(value => {
        const encoded = new TextEncoder().encode(value);
        return encoded.byteLength <= maxBytes && UTF8_ROUND_TRIP_DECODER.decode(encoded) === value;
    }, `must be well-formed UTF-8 up to ${maxBytes} bytes`);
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
const AttachmentGuidSchema = z
    .string()
    .min(1)
    .refine(value => {
        const encoded = new TextEncoder().encode(value);
        return (
            encoded.byteLength <= MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES &&
            UTF8_ROUND_TRIP_DECODER.decode(encoded) === value
        );
    }, `attachment GUID must be well-formed UTF-8 up to ${MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES} bytes`);
const MessagePartTopologySchema = z
    .object({
        complete: z.boolean(),
        originalPartIndexes: z
            .array(z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX))
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(values => new Set(values).size === values.length),
        currentParts: z
            .array(
                z
                    .object({
                        index: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX),
                        kind: z.enum(["text", "attachment", "unknown"]),
                        attachmentGuids: z
                            .array(AttachmentGuidSchema)
                            .max(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP)
                            .refine(values => new Set(values).size === values.length)
                            .optional()
                    })
                    .strict()
            )
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(parts => new Set(parts.map(part => part.index)).size === parts.length),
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
            .refine(owners => new Set(owners.map(owner => owner.attachmentGuid)).size === owners.length)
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
/** Strict shared validator for the four-style projection emitted by every message read path. */
export const MessageAttributedBodySchema = z
    .tuple([
        z
            .object({
                string: z
                    .string()
                    .min(1)
                    .max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES)
                    .refine(value => {
                        const encoded = new TextEncoder().encode(value);
                        return (
                            encoded.byteLength <= MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES &&
                            UTF8_ROUND_TRIP_DECODER.decode(encoded) === value &&
                            !value.includes("\uFFFC")
                        );
                    }, "formatted text must be bounded valid UTF-8 without attachment placeholders"),
                runs: z
                    .array(
                        z
                            .object({
                                range: z.tuple([
                                    z.number().int().min(0).max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES),
                                    z.number().int().min(1).max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES)
                                ]),
                                attributes: z
                                    .object({
                                        __kIMTextBoldAttributeName: z.literal(1).optional(),
                                        __kIMTextItalicAttributeName: z.literal(1).optional(),
                                        __kIMTextUnderlineAttributeName: z.literal(1).optional(),
                                        __kIMTextStrikethroughAttributeName: z.literal(1).optional(),
                                        // A confirmed @mention: presence only, never the address.
                                        __kIMMentionConfirmedMention: z.literal(1).optional()
                                    })
                                    .strict()
                            })
                            .strict()
                    )
                    .min(1)
                    .max(MESSAGE_ATTRIBUTED_BODY_MAX_RUNS)
            })
            .strict()
    ])
    .superRefine(([body], ctx) => {
        let cursor = 0;
        let hasFormatting = false;
        for (const [index, run] of body.runs.entries()) {
            const [location, length] = run.range;
            const end = location + length;
            const before = body.string.charCodeAt(end - 1);
            const after = body.string.charCodeAt(end);
            if (
                location !== cursor ||
                end > body.string.length ||
                (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
            ) {
                ctx.addIssue({ code: "custom", path: [0, "runs", index, "range"], message: "invalid UTF-16 range" });
            }
            cursor = end;
            if (Object.values(run.attributes).some(value => value === 1)) hasFormatting = true;
        }
        if (cursor !== body.string.length || !hasFormatting) {
            ctx.addIssue({
                code: "custom",
                path: [0, "runs"],
                message: "formatted runs must cover the body and contain an allowed style or mention"
            });
        }
    });

const RcsTempGuidSchema = z
    .string()
    .min(1)
    .max(RCS_TEMP_GUID_MAX_BYTES)
    .refine(value => {
        const encoded = new TextEncoder().encode(value);
        return encoded.byteLength <= RCS_TEMP_GUID_MAX_BYTES && UTF8_ROUND_TRIP_DECODER.decode(encoded) === value;
    }, `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`);

interface RcsAttemptCorrelatedMessage {
    tempGuid?: string;
    attemptGuid?: string;
    clientAttemptGeneration?: number;
    isFromMe: boolean;
}

/** The three RCS attempt fields travel together, and only on an outbound message. */
export function validateRcsAttemptCorrelation(message: RcsAttemptCorrelatedMessage, ctx: z.RefinementCtx): void {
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

// A message without its `chats` hydration, as get-chat-messages and a chat's lastMessage carry it.
// Neither ever hydrates that key, so leaving it out avoids accepting a shape they cannot emit; the
// bbd routes that do hydrate `chats` extend this schema with it.
export const ChatMessageBaseSchema = z
    .object({
        guid: z.string(),
        providerEpoch: RcsProviderEpochSchema.optional(),
        tempGuid: RcsTempGuidSchema.optional(),
        attemptGuid: z.guid().max(RCS_ATTEMPT_GUID_MAX_CHARS).optional(),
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
        error: z.number().int().optional(),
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
        handle: HandleSchema.nullable().optional(),
        isSpam: z.boolean().optional()
    })
    .strict();

/**
 * The cross-field rules for one message: RCS attempt correlation, a part topology that agrees with
 * the summarized unsent parts and the hydrated attachments, and no unsent message or part that still
 * carries the content it removed.
 */
export function validateMessageContentProjection(
    message: z.infer<typeof ChatMessageBaseSchema>,
    ctx: z.RefinementCtx
): void {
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

export const ChatMessageSchema = ChatMessageBaseSchema.superRefine(validateMessageContentProjection);

/** Full strict producer shape, including every optional hydration emitted by `get-chats` and `get-chat`. */
export const ChatSchema = z
    .object({
        guid: z.string(),
        providerEpoch: RcsProviderEpochSchema.optional(),
        chatIdentifier: z.string().nullable(),
        displayName: z.string().nullable(),
        style: NullableFiniteNumber,
        isArchived: z.boolean(),
        groupId: z.string().nullable(),
        participants: z.array(HandleSchema).optional(),
        lastMessage: ChatMessageSchema.nullable().optional(),
        backgroundChannelGuid: z.string().nullable().optional(),
        groupPhotoGuid: z.string().nullable().optional(),
        lastReadMessageTimestamp: NullableFiniteNumber.optional(),
        isFiltered: z.boolean().optional()
    })
    .strict();

// Compile-time checks against the frozen protocol types that bbd's serializers return: `tsc` fails
// when a field is added, removed, retyped or made optional on one side only. Exact compares the two
// types themselves, so even an extra optional field fails; assignability in both directions would
// let one through. Two differences are by design: the message schema has no `chats` key (the bbd
// routes that hydrate it add it), and it lists MessageV1's two RCS attempt cases as one object with
// three optional fields. Omit keeps only the keys both cases share, so the message check cannot see a
// key on one case only; the key check compares the keys of either case and catches it. Not caught:
// which attempt fields travel together (all three or none, and only on an outbound message), since
// each is compared merged across both cases; validateRcsAttemptCorrelation checks that at run time.
// Value rules (bounds, patterns, refinements), key order and strict mode are not part of the types,
// so they are not caught either.
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<Condition extends true> = Condition;
type Flatten<T> = { [Key in keyof T]: T[Key] };
/** Every key that any member of a union has; keyof on a union gives only the keys all members share. */
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
/** MessageV1 as the chat message schema models it. */
type ChatMessageV1 = Omit<MessageV1, "chats">;
type _HandleMatchesProtocol = Assert<Exact<z.output<typeof HandleSchema>, HandleV1>>;
type _AttachmentMatchesProtocol = Assert<Exact<z.output<typeof AttachmentSchema>, AttachmentV1>>;
type _ChatMessageMatchesProtocol = Assert<Exact<z.output<typeof ChatMessageSchema>, ChatMessageV1>>;
type _ChatMessageKeysMatchProtocol = Assert<
    Exact<KeysOfUnion<z.output<typeof ChatMessageSchema>>, Exclude<KeysOfUnion<MessageV1>, "chats">>
>;
type _ChatMatchesProtocol = Assert<
    Exact<z.output<typeof ChatSchema>, Flatten<Omit<ChatV1, "lastMessage"> & { lastMessage?: ChatMessageV1 | null }>>
>;
// The two protocol keys rewritten above still have the shape these checks assume.
type _LastMessageAsAssumed = Assert<Exact<Pick<ChatV1, "lastMessage">, { lastMessage?: MessageV1 | null }>>;
type _ChatsAsAssumed = Assert<Exact<Pick<MessageV1, "chats">, { chats?: ChatV1[] }>>;
