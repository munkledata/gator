/**
 * The six send operations: send-message, new-chat, send-attachment, send-contact, send-location and
 * send-reaction. buildActionOperations (actionOperations.ts) lists them first, and
 * composeOperationRegistry.ts registers that list.
 */
import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX, type ContactCardV1 } from "@bluebubbles/protocol";
import { ChatSchema } from "@bluebubbles/admin-contract";
import { mapRcsConversationToChat } from "../../rcs/rcsMapping";
import { defineContractOperation, type Operation } from "../Operation";
import { messageDispatchMayHaveOccurred, type MultipartPart } from "../../messaging/MessageSender";
import { IdempotencyCacheError } from "../../messaging/IdempotencyCache";
import { buildVCard, contactFileName } from "../../messaging/vcard";
import { buildVLocation, VLOCATION_FILE_NAME } from "../../messaging/vlocation";
import { RCS_TEMP_GUID_MAX_BYTES } from "../../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import { isRcsProviderEpoch } from "../../rcs/rcsProviderIdentity";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
import { IMessageNewChatInputSchema } from "../../private-api/IMessageNewChatCreator";
import {
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendUnavailableError,
    isValidRestoredText,
    restoredChatKind
} from "../../private-api/IMessageRestoredFeatures";
import { isValidTapbackInput } from "../../private-api/IMessageTapbackSender";
import { PrivateApiGroupTargetRefusedError } from "../../private-api/PrivateApiTransport";
import {
    IMESSAGE_CONTACT_MAX_BYTES,
    IMESSAGE_CONTACT_REPLAY_TTL_MS,
    IMessageContactUnavailableError
} from "../../private-api/IMessageContactSender";
import {
    IMESSAGE_REPLY_REPLAY_TTL_MS,
    IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES,
    IMessageReplyUnavailableError
} from "../../private-api/IMessageReplySender";
import {
    IMESSAGE_REACTION_REPLAY_TTL_MS,
    IMessageReactionUnavailableError
} from "../../private-api/IMessageReactionSender";
import {
    IMESSAGE_LOCATION_REPLAY_TTL_MS,
    IMessageLocationUnavailableError
} from "../../private-api/IMessageLocationSender";
import {
    RCS_EXAMPLE_CHAT_GUID,
    RcsClientAttemptGenerationSchema,
    isBoundedTempGuid,
    ContactVCardValueSchema,
    ContactVCardRequiredValueSchema,
    TempGuidInputSchema,
    SendResultSchema,
    RcsAttemptAwareSendResultSchema,
    NewChatResultSchema,
    IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR,
    UNSUPPORTED_RCS_REACTION_ERROR,
    actionOperationErrors,
    ATTACHMENT_STAGING_ERRORS,
    ATTACHMENT_DISPATCH_ERRORS,
    IMESSAGE_CONTACT_ERRORS,
    IMESSAGE_REPLY_ERRORS,
    IMESSAGE_TEXT_NOT_SENT_ERRORS,
    IMESSAGE_REACTION_ERRORS,
    IMESSAGE_LOCATION_ERRORS,
    IMESSAGE_RESTORED_SEND_ERRORS,
    IMessageContactInvalidTargetError,
    IMessageContactTooLargeError,
    IMessageReactionInvalidTargetError,
    IMessageReplyInvalidTargetError,
    IMessageLocationInvalidTargetError
} from "./actionOperationContracts";
import {
    requireDurableSendLedger,
    validateSendAttemptInput,
    withIdempotency,
    type ActionHelpers,
    type ActionOperationDeps
} from "./actionOperationHelpers";

/** A single mention range: `[start, start + length)` indices into the message `text` (UTF-16). */
export interface MentionRange {
    start: number;
    length: number;
    /** The mentioned handle's address retained by the retired helper protocol. */
    address: string;
}

/**
 * Split `text` into the `send-multipart` parts that render @mentions. Mentions are sorted by
 * `start`, then the string is walked emitting a plain-text run for each non-mention gap and a
 * mention run (`mention: address`) for each range; empty gaps are skipped. Ranges are UTF-16
 * string indices into `text`. Pure — unit-tested in isolation.
 */
export function buildMentionParts(text: string, mentions: MentionRange[]): MultipartPart[] {
    const sorted = [...mentions].sort((a, b) => a.start - b.start);
    const parts: MultipartPart[] = [];
    let cursor = 0;
    for (const m of sorted) {
        // The plain-text gap before this mention (skip if the mention starts at/behind the cursor).
        if (m.start > cursor) {
            const gap = text.slice(cursor, m.start);
            if (gap.length > 0) parts.push({ partIndex: 0, text: gap });
        }
        parts.push({ partIndex: 0, text: text.slice(m.start, m.start + m.length), mention: m.address });
        cursor = Math.max(cursor, m.start + m.length);
    }
    // The trailing remainder after the last mention.
    if (cursor < text.length) parts.push({ partIndex: 0, text: text.slice(cursor) });
    return parts;
}

/** send-message, new-chat, send-attachment, send-contact, send-location and send-reaction, in that order. */
export function buildSendOperations(deps: ActionOperationDeps, helpers: ActionHelpers): Operation[] {
    const {
        messagingGateway,
        requireAdmittedMessagingTextSend,
        requireAdmittedMessagingNewChat,
        requireAdmittedMessagingAttachment,
        requirePerformedMessagingReaction,
        rcsChatFinder,
        rcsRefusalError
    } = helpers;
    return [
        defineContractOperation({
            name: "send-message",
            method: "POST",
            path: "/api/v1/message/text",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    text: z.string().optional(),
                    subject: z.string().optional(),
                    effectId: z.string().optional(),
                    selectedMessageGuid: z.string().optional(),
                    partIndex: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                    ddScan: z.coerce.boolean().optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    attributedBody: z.unknown().optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional(),
                    // "private-api" remains a compatibility spelling that returns the fixed unavailable
                    // failure in this retired-helper build. "apple-script" forces supported plain text.
                    method: z.enum(["private-api", "apple-script"]).optional(),
                    // @mention ranges over `text` (UTF-16 indices). Non-RCS mentions retain the old
                    // multipart request shape but fail at the retired Private API transport.
                    mentions: z
                        .array(
                            z.object({
                                start: z.coerce.number().int().min(0),
                                length: z.coerce.number().int().min(1),
                                address: z.string().min(1)
                            })
                        )
                        .optional()
                })
                .superRefine((input, context) => {
                    // Only the retired Private API used this field. Refusing it here, before the
                    // handler, also keeps a deeply nested value away from the idempotency fingerprint.
                    if (input.attributedBody !== undefined) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["attributedBody"],
                            message:
                                "attributedBody is no longer supported; send plain text or use /api/v1/message/formatted"
                        });
                        return;
                    }
                    const hasTarget = input.selectedMessageGuid !== undefined;
                    const hasPart = input.partIndex !== undefined;
                    if (hasTarget !== hasPart) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: hasTarget ? ["partIndex"] : ["selectedMessageGuid"],
                            message: "selectedMessageGuid and partIndex must be supplied together"
                        });
                        return;
                    }
                    if (!hasTarget) return;

                    const target = input.selectedMessageGuid!;
                    if (
                        target.length === 0 ||
                        target.trim() !== target ||
                        Array.from(target).some(
                            character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                        ) ||
                        Buffer.byteLength(target, "utf8") > 1024 ||
                        Buffer.from(target, "utf8").toString("utf8") !== target
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["selectedMessageGuid"],
                            message: "selectedMessageGuid must be a bounded exact message GUID"
                        });
                    }
                    // An RCS inline reply is an ordinary RCS text send that names its target.
                    if (isRcsChatGuid(input.chatGuid)) {
                        if (input.partIndex !== 0) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["partIndex"],
                                message: "RCS replies require exact partIndex 0"
                            });
                        }
                        return;
                    }
                    // FP-006: part-N (and group) replies only while their switches are on.
                    const restoredReply = deps.sender.restored?.partReply?.canSend(input) === true;
                    if (restoredReply && !isValidRestoredText(input.text)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["text"],
                            message:
                                "group and part replies need nonblank text up to 64 KiB without control characters other than tab and newline"
                        });
                        return;
                    }
                    if (input.partIndex !== 0 && !restoredReply) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["partIndex"],
                            message: "narrow iMessage replies require exact partIndex 0"
                        });
                    }
                    if (
                        typeof input.text !== "string" ||
                        input.text.trim().length === 0 ||
                        input.text.includes("\0") ||
                        Buffer.byteLength(input.text, "utf8") > IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES ||
                        Buffer.from(input.text, "utf8").toString("utf8") !== input.text
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["text"],
                            message: `narrow iMessage replies require nonblank UTF-8 text up to ${IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES} bytes`
                        });
                    }
                    if (
                        typeof input.tempGuid !== "string" ||
                        input.tempGuid.trim().length === 0 ||
                        !isBoundedTempGuid(input.tempGuid)
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["tempGuid"],
                            message: "narrow iMessage replies require a bounded non-empty tempGuid"
                        });
                    }
                    for (const key of [
                        "subject",
                        "effectId",
                        "ddScan",
                        "attributedBody",
                        "clientAttemptGeneration",
                        "method",
                        "mentions"
                    ] as const) {
                        if (input[key] !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: [key],
                                message: `${key} is not admitted for narrow iMessage replies`
                            });
                        }
                    }
                }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-message", [
                ...IMESSAGE_REPLY_ERRORS,
                ...IMESSAGE_RESTORED_SEND_ERRORS,
                ...IMESSAGE_TEXT_NOT_SENT_ERRORS
            ]),
            examples: [
                {
                    name: "sent-text",
                    input: { chatGuid: "iMessage;-;example-chat", text: "Hello", method: "apple-script" },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                },
                {
                    name: "replied-imessage-text",
                    input: {
                        chatGuid: "iMessage;-;+15551234567",
                        text: "Plain reply",
                        selectedMessageGuid: "target-message-guid",
                        partIndex: 0,
                        tempGuid: "client-generated-reply-id"
                    },
                    output: { guid: "new-message-guid", viaPrivateApi: true }
                },
                {
                    name: "sent-rcs-text",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        text: "Hello",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000000",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send plain text, including a narrowly gated reply to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                // An RCS inline reply goes through the ordinary RCS text send below.
                if (input.selectedMessageGuid !== undefined && !isRcsChatGuid(input.chatGuid)) {
                    if (!input.tempGuid) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            "iMessage replies require a non-empty tempGuid"
                        );
                    }
                    if (!deps.idempotency) throw new IMessageReplyUnavailableError();
                    return withIdempotency(deps, input.tempGuid, "send-message", input, async lease => {
                        // FP-006: a group or part-N reply needs its own switches and an exact group or
                        // one-to-one chat in chat.db; the reviewed reply stays one-to-one part zero.
                        const restoredReply = deps.sender.restored?.partReply?.canSend(input) === true;
                        if (!restoredReply && !deps.sender.canSendNarrowReply()) {
                            throw new IMessageReplyUnavailableError();
                        }
                        let row: Record<string, unknown> | undefined;
                        let targetBelongsToChat: boolean;
                        try {
                            row = deps.chatReader.getChatByGuid(input.chatGuid);
                            targetBelongsToChat =
                                deps.chatReader.hasMessageInChat?.(input.chatGuid, input.selectedMessageGuid!) === true;
                        } catch {
                            throw new IMessageReplyUnavailableError();
                        }
                        const replyChatKind = restoredReply ? restoredChatKind(input.chatGuid) : "direct";
                        if (
                            replyChatKind === undefined ||
                            (!restoredReply && !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid)) ||
                            Array.from(input.chatGuid).some(
                                character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                            ) ||
                            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                            Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid ||
                            !isExactIMessageChat(row, input.chatGuid, replyChatKind) ||
                            !targetBelongsToChat
                        ) {
                            throw new IMessageReplyInvalidTargetError();
                        }
                        try {
                            lease?.retainSuccessFor(IMESSAGE_REPLY_REPLAY_TTL_MS);
                            return await deps.sender.sendNarrowReply({
                                chatGuid: input.chatGuid,
                                messageGuid: input.selectedMessageGuid!,
                                partIndex: input.partIndex ?? 0,
                                text: input.text!
                            });
                        } catch (error) {
                            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
                            if (error instanceof PrivateApiGroupTargetRefusedError) {
                                throw new IMessageReplyInvalidTargetError();
                            }
                            if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                            throw error;
                        }
                    });
                }
                // FP-006: subject line plus text, one-to-one or group, only while its switch is on.
                // With the switch off this falls through to the unchanged path below.
                const subjectSender = deps.sender.restored?.subject;
                if (input.subject !== undefined && !isRcsChatGuid(input.chatGuid) && subjectSender?.isConnected()) {
                    const subjectChatKind = restoredChatKind(input.chatGuid);
                    if (
                        subjectChatKind === undefined ||
                        input.text === undefined ||
                        input.effectId !== undefined ||
                        input.ddScan !== undefined ||
                        input.method !== undefined ||
                        input.mentions !== undefined ||
                        input.clientAttemptGeneration !== undefined
                    ) {
                        throw new IMessageRestoredSendInvalidTargetError();
                    }
                    if (!input.tempGuid) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            "iMessage subject messages require a non-empty tempGuid"
                        );
                    }
                    requireDurableSendLedger(deps, "durable iMessage subject retry protection is unavailable");
                    return withIdempotency(deps, input.tempGuid, "send-message", input, async lease => {
                        const row = readChatRowOrThrow(
                            deps.chatReader,
                            input.chatGuid,
                            () => new IMessageRestoredSendUnavailableError()
                        );
                        if (!isExactIMessageChat(row, input.chatGuid, subjectChatKind)) {
                            throw new IMessageRestoredSendInvalidTargetError();
                        }
                        try {
                            lease?.retainSuccessFor(IMESSAGE_REPLY_REPLAY_TTL_MS);
                            const sent = await subjectSender.sendSubjectMessage({
                                chatGuid: input.chatGuid,
                                subject: input.subject!,
                                message: input.text!
                            });
                            return { guid: sent.guid, viaPrivateApi: true as const };
                        } catch (error) {
                            if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                            throw error;
                        }
                    });
                }
                const text = input.text;
                const mentions = input.mentions;
                const multipartParts =
                    mentions && mentions.length > 0 && text ? () => buildMentionParts(text, mentions) : undefined;
                // Classify and admit RCS before reserving the durable tempGuid. The returned
                // dispatch is already bound to one transport and owns its uncertain-outcome rule.
                const admitted = requireAdmittedMessagingTextSend(
                    messagingGateway.admitTextSend(input, multipartParts)
                );
                // Dedup a retried send by tempGuid so the same message isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-message", input, lease => admitted.dispatch(lease));
            }
        }),
        defineContractOperation({
            name: "new-chat",
            method: "POST",
            path: "/api/v1/chat/new",
            auth: true,
            input: z
                .object({
                    addresses: z.array(z.string().min(1)).min(1),
                    message: z.string().min(1),
                    service: z.string().optional(),
                    providerEpoch: z.string().refine(isRcsProviderEpoch).optional(),
                    method: z.string().optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
                })
                .superRefine((input, context) => {
                    if ((input.service ?? "").toUpperCase() === "RCS" && input.addresses.length !== 1) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["addresses"],
                            message: "RCS chat creation requires exactly one address"
                        });
                    } else if ((input.service ?? "").toUpperCase() === "RCS" && input.providerEpoch === undefined) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["providerEpoch"],
                            message: "RCS chat creation requires the current provider epoch"
                        });
                    } else if ((input.service ?? "").toUpperCase() !== "RCS") {
                        const parsed = IMessageNewChatInputSchema.safeParse({
                            addresses: input.addresses,
                            service: input.service,
                            message: input.message,
                            tempGuid: input.tempGuid
                        });
                        if (!parsed.success) {
                            for (const issue of parsed.error.issues) {
                                context.addIssue({
                                    code: z.ZodIssueCode.custom,
                                    path: issue.path,
                                    message: issue.message
                                });
                            }
                        }
                        if (input.method !== undefined && input.method !== "private-api") {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["method"],
                                message: "iMessage new-chat supports only the reviewed helper method"
                            });
                        }
                        if (input.clientAttemptGeneration !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["clientAttemptGeneration"],
                                message: "clientAttemptGeneration is reserved for RCS"
                            });
                        }
                        if (input.providerEpoch !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["providerEpoch"],
                                message: "providerEpoch is reserved for RCS"
                            });
                        }
                    }
                }),
            outputSchema: NewChatResultSchema,
            errors: actionOperationErrors("new-chat", [IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR]),
            examples: [
                {
                    name: "created-rcs-chat",
                    input: {
                        addresses: ["+15551234567"],
                        message: "Hello",
                        service: "RCS",
                        providerEpoch: "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: RCS_EXAMPLE_CHAT_GUID,
                        tempGuid: "client-generated-id",
                        attemptGuid: "00000000-0000-4000-8000-000000000001",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Create an RCS chat or, when separately admitted, one plain one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const isRcs = (input.service ?? "").toUpperCase() === "RCS";
                // Admission remains first for RCS so a disabled, unwired, or stale pairing cannot
                // be mistaken for an idempotency outage. Once admitted, every iMessage creation
                // and every attempt-aware SHARE RCS creation requires a crash-safe reservation
                // before either transport can create a conversation or send its initial message.
                const admitted = requireAdmittedMessagingNewChat(messagingGateway.admitNewChat(input));
                if (!isRcs || input.clientAttemptGeneration !== undefined) {
                    requireDurableSendLedger(deps, "durable new-chat retry protection is unavailable");
                }
                return withIdempotency(deps, input.tempGuid, "new-chat", input, lease => admitted.dispatch(lease));
            }
        }),
        defineContractOperation({
            name: "find-or-create-rcs-chat",
            method: "POST",
            path: "/api/v1/rcs/chat/find-or-create",
            auth: true,
            input: z
                .object({
                    address: z.string().trim().min(1).max(320).optional(),
                    /** The members of a group, instead of `address`. */
                    addresses: z.array(z.string().trim().min(1).max(320)).min(2).max(99).optional(),
                    providerEpoch: z.string().refine(isRcsProviderEpoch)
                })
                .strict()
                .superRefine((input, context) => {
                    if ((input.address === undefined) === (input.addresses === undefined)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["address"],
                            message: "supply either address or addresses"
                        });
                    } else if (input.addresses && new Set(input.addresses).size !== input.addresses.length) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["addresses"],
                            message: "addresses must not repeat"
                        });
                    }
                }),
            outputSchema: z.object({ chat: ChatSchema }).strict(),
            errors: actionOperationErrors("find-or-create-rcs-chat"),
            examples: [
                {
                    name: "found-rcs-chat",
                    input: {
                        address: "+15551234567",
                        providerEpoch: "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4"
                    },
                    output: {
                        chat: {
                            guid: RCS_EXAMPLE_CHAT_GUID,
                            providerEpoch: "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4",
                            chatIdentifier: "+15551234567",
                            displayName: null,
                            style: 45,
                            isArchived: false,
                            groupId: null,
                            participants: [
                                {
                                    address: "+15551234567",
                                    country: null,
                                    uncanonicalizedId: null,
                                    service: "RCS"
                                }
                            ]
                        }
                    }
                }
            ],
            summary: "Find, or create empty, the RCS chat for one address or a group of addresses without sending",
            handler: async (_ctx, input) => {
                // Google's get-or-create returns an existing thread unchanged; no message is sent,
                // so the app sends through its normal outgoing path afterwards.
                const result = await rcsChatFinder.findOrCreate(
                    input.addresses ?? [input.address!],
                    input.providerEpoch
                );
                if (result.kind !== "found") throw rcsRefusalError(result.reason);
                return {
                    chat: mapRcsConversationToChat(result.conversation, result.providerEpoch, {
                        withParticipants: true
                    })
                };
            }
        }),
        defineContractOperation({
            name: "send-attachment",
            method: "POST",
            path: "/api/v1/message/attachment",
            auth: true,
            input: z.object({
                chatGuid: z.string().min(1),
                name: z.string().min(1),
                // Base64-encoded file bytes (kept on the JSON envelope — no extra dep).
                data: z.string().min(1),
                isAudioMessage: z.coerce.boolean().optional(),
                subject: z.string().optional(),
                effectId: z.string().optional(),
                selectedMessageGuid: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                tempGuid: TempGuidInputSchema.optional(),
                clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
            }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-attachment", ATTACHMENT_DISPATCH_ERRORS),
            examples: [
                {
                    name: "sent-rcs-attachment",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        name: "example.txt",
                        data: "SGVsbG8=",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000002",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send an RCS attachment; iMessage attachments require the retired Private API",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const admitted = requireAdmittedMessagingAttachment(
                    messagingGateway.admitAttachmentSend(input.chatGuid)
                );
                // Dedup a retried attachment send by tempGuid so the same file isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-attachment", input, lease =>
                    admitted.dispatch(
                        {
                            name: input.name,
                            dataBase64: input.data,
                            isAudioMessage: input.isAudioMessage,
                            subject: input.subject,
                            effectId: input.effectId,
                            selectedMessageGuid: input.selectedMessageGuid,
                            partIndex: input.partIndex,
                            tempGuid: input.tempGuid,
                            clientAttemptGeneration: input.clientAttemptGeneration
                        },
                        lease
                    )
                );
            }
        }),
        defineContractOperation({
            name: "send-contact",
            method: "POST",
            path: "/api/v1/message/contact",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    firstName: ContactVCardValueSchema.optional(),
                    lastName: ContactVCardValueSchema.optional(),
                    organization: ContactVCardValueSchema.optional(),
                    phones: z
                        .array(
                            z.object({
                                number: ContactVCardRequiredValueSchema,
                                label: z.string().max(128).optional()
                            })
                        )
                        .max(32)
                        .optional(),
                    emails: z
                        .array(
                            z.object({
                                address: ContactVCardRequiredValueSchema,
                                label: z.string().max(128).optional()
                            })
                        )
                        .max(32)
                        .optional(),
                    // RCS keeps the existing media-send fidelity fields; iMessage rejects them below.
                    subject: z.string().optional(),
                    effectId: z.string().optional(),
                    selectedMessageGuid: z.string().min(1).optional(),
                    partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
                })
                // A contact must carry SOMETHING — a name, an org, a phone, or an email — else the
                // generated card would be an empty "Contact" placeholder. Reject with a clear 400.
                .refine(
                    v =>
                        Boolean(
                            (v.firstName ?? "").trim() ||
                            (v.lastName ?? "").trim() ||
                            (v.organization ?? "").trim() ||
                            (v.phones?.length ?? 0) > 0 ||
                            (v.emails?.length ?? 0) > 0
                        ),
                    { message: "a contact needs at least a name, organization, phone, or email" }
                )
                .superRefine((input, context) => {
                    const hasSelectedMessageGuid = input.selectedMessageGuid !== undefined;
                    const hasPartIndex = input.partIndex !== undefined;
                    if (hasSelectedMessageGuid !== hasPartIndex) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: hasSelectedMessageGuid ? ["partIndex"] : ["selectedMessageGuid"],
                            message: "selectedMessageGuid and partIndex must be supplied together"
                        });
                    }
                    if (hasSelectedMessageGuid && isRcsChatGuid(input.chatGuid)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["selectedMessageGuid"],
                            message: "threaded contact replies are not supported for RCS"
                        });
                    }
                    if (
                        !isRcsChatGuid(input.chatGuid) &&
                        (input.subject !== undefined ||
                            input.effectId !== undefined ||
                            hasSelectedMessageGuid ||
                            input.clientAttemptGeneration !== undefined)
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["chatGuid"],
                            message:
                                "iMessage contact cards do not support captions, effects, replies, or RCS retry generations"
                        });
                    }
                }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-contact", [...ATTACHMENT_DISPATCH_ERRORS, ...IMESSAGE_CONTACT_ERRORS]),
            examples: [
                {
                    name: "sent-rcs-contact",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        firstName: "Example",
                        lastName: "Person",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000003",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send an RCS contact card or a generated card to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const contact: ContactCardV1 = {
                    firstName: input.firstName,
                    lastName: input.lastName,
                    organization: input.organization,
                    phones: input.phones,
                    emails: input.emails
                };
                const vCard = Buffer.from(buildVCard(contact), "utf8");
                const name = contactFileName(contact);
                if (isRcsChatGuid(input.chatGuid)) {
                    const admitted = requireAdmittedMessagingAttachment(
                        messagingGateway.admitAttachmentSend(input.chatGuid)
                    );
                    return withIdempotency(deps, input.tempGuid, "send-contact", input, lease =>
                        admitted.dispatch(
                            {
                                name,
                                dataBase64: vCard.toString("base64"),
                                subject: input.subject,
                                effectId: input.effectId,
                                tempGuid: input.tempGuid,
                                clientAttemptGeneration: input.clientAttemptGeneration
                            },
                            lease
                        )
                    );
                }

                if (!input.tempGuid) {
                    throw new IdempotencyCacheError(
                        "idempotency_key_invalid",
                        "iMessage contact cards require a non-empty tempGuid"
                    );
                }
                if (vCard.length > IMESSAGE_CONTACT_MAX_BYTES) throw new IMessageContactTooLargeError();
                // FP-006: a group card only while its switch is on and chat.db proves an iMessage group.
                const groupContact =
                    restoredChatKind(input.chatGuid) === "group" &&
                    deps.sender.restored?.groupContact?.isConnected() === true;
                if (!deps.idempotency || !(groupContact || deps.sender.canSendNarrowContact())) {
                    throw new IMessageContactUnavailableError();
                }
                const row = readChatRowOrThrow(
                    deps.chatReader,
                    input.chatGuid,
                    () => new IMessageContactUnavailableError()
                );
                if (groupContact) {
                    if (!isExactIMessageChat(row, input.chatGuid, "group"))
                        throw new IMessageContactInvalidTargetError();
                } else if (
                    !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                    input.chatGuid.includes("\0") ||
                    input.chatGuid.includes("\r") ||
                    input.chatGuid.includes("\n") ||
                    Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                    !isExactIMessageChat(row, input.chatGuid, "direct")
                ) {
                    throw new IMessageContactInvalidTargetError();
                }

                return withIdempotency(deps, input.tempGuid, "send-contact", input, async lease => {
                    try {
                        lease?.retainSuccessFor(IMESSAGE_CONTACT_REPLAY_TTL_MS);
                        return await deps.sender.sendNarrowContact({
                            chatGuid: input.chatGuid,
                            name,
                            data: vCard
                        });
                    } catch (error) {
                        // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
                        if (error instanceof PrivateApiGroupTargetRefusedError) {
                            throw new IMessageContactInvalidTargetError();
                        }
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-location",
            method: "POST",
            path: "/api/v1/message/location",
            auth: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    latitude: z.number().finite().min(-90).max(90),
                    longitude: z.number().finite().min(-180).max(180),
                    tempGuid: z
                        .string()
                        .min(1)
                        .refine(isBoundedTempGuid, {
                            message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                        })
                })
                .strict(),
            outputSchema: SendResultSchema,
            errors: actionOperationErrors("send-location", [...ATTACHMENT_STAGING_ERRORS, ...IMESSAGE_LOCATION_ERRORS]),
            examples: [
                {
                    name: "sent-current-location",
                    input: {
                        chatGuid: "iMessage;-;+15551234567",
                        latitude: 37.7749,
                        longitude: -122.4194,
                        tempGuid: "client-generated-location-id"
                    },
                    output: { guid: "server-message-guid", viaPrivateApi: true }
                }
            ],
            summary: "Send one current-location card to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage location retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-location", input, async lease => {
                    // FP-006: a group card only while its switch is on and chat.db proves an iMessage group.
                    const groupLocation =
                        restoredChatKind(input.chatGuid) === "group" &&
                        deps.sender.restored?.groupLocation?.isConnected() === true;
                    if (!groupLocation && !deps.sender.canSendNarrowLocation()) {
                        throw new IMessageLocationUnavailableError();
                    }

                    const row = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageLocationUnavailableError()
                    );
                    if (groupLocation) {
                        if (!isExactIMessageChat(row, input.chatGuid, "group")) {
                            throw new IMessageLocationInvalidTargetError();
                        }
                    } else if (
                        !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                        input.chatGuid.includes("\0") ||
                        input.chatGuid.includes("\r") ||
                        input.chatGuid.includes("\n") ||
                        Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                        !isExactIMessageChat(row, input.chatGuid, "direct")
                    ) {
                        throw new IMessageLocationInvalidTargetError();
                    }

                    const data = Buffer.from(buildVLocation(input.latitude, input.longitude), "utf8");
                    try {
                        lease?.retainSuccessFor(IMESSAGE_LOCATION_REPLAY_TTL_MS);
                        return await deps.sender.sendNarrowLocation({
                            chatGuid: input.chatGuid,
                            name: VLOCATION_FILE_NAME,
                            data
                        });
                    } catch (error) {
                        // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
                        if (error instanceof PrivateApiGroupTargetRefusedError) {
                            throw new IMessageLocationInvalidTargetError();
                        }
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-reaction",
            method: "POST",
            path: "/api/v1/message/react",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    // Classic tapback name or the emoji selector "emoji"/"-emoji" (macOS 15+).
                    reactionType: z.string().min(1),
                    messageGuid: z.string().min(1),
                    // The emoji glyph, required when reactionType is "emoji"/"-emoji".
                    reactionEmoji: z.string().min(1).optional(),
                    partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                    // Optional retry key for iMessage tapbacks, checked like send-message's tempGuid.
                    tempGuid: TempGuidInputSchema.optional()
                })
                // An emoji tapback needs a glyph; a classic tapback must not carry one (else the
                // glyph would silently override the named type into an emoji tapback).
                .refine(v => !/^-?emoji$/i.test(v.reactionType) || (v.reactionEmoji?.length ?? 0) > 0, {
                    message: 'reactionEmoji is required when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                })
                .refine(v => /^-?emoji$/i.test(v.reactionType) || v.reactionEmoji === undefined, {
                    message: 'reactionEmoji is only valid when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                })
                .refine(
                    v =>
                        isRcsChatGuid(v.chatGuid) ||
                        // FP-006: group, emoji and part-N tapbacks, only while every switch the request
                        // needs is on (a listed helper build plus the owner setting).
                        (deps.sender.restored?.tapback?.canSend(v) === true &&
                            isValidTapbackInput({ ...v, emoji: v.reactionEmoji })) ||
                        (/^(?:iMessage|any);-;.+$/.test(v.chatGuid) &&
                            !Array.from(v.chatGuid).some(
                                character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                            ) &&
                            v.partIndex === 0 &&
                            v.reactionEmoji === undefined &&
                            /^(?:-?)(?:love|like|dislike|laugh|emphasize|question)$/.test(v.reactionType)),
                    {
                        message: "iMessage reactions require a one-to-one chat, exact part zero, and a classic tapback",
                        path: ["reactionType"]
                    }
                ),
            outputSchema: SendResultSchema,
            errors: actionOperationErrors("send-reaction", [
                UNSUPPORTED_RCS_REACTION_ERROR,
                ...IMESSAGE_RESTORED_SEND_ERRORS,
                ...IMESSAGE_REACTION_ERRORS
            ]),
            examples: [
                {
                    name: "sent-rcs-reaction",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        reactionType: "love",
                        messageGuid: "example-message-guid"
                    },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                },
                {
                    name: "sent-imessage-tapback-with-retry-key",
                    input: {
                        chatGuid: "iMessage;-;+15551234567",
                        reactionType: "love",
                        messageGuid: "target-message-guid",
                        partIndex: 0,
                        tempGuid: "client-generated-reaction-id"
                    },
                    output: { guid: "new-reaction-guid", viaPrivateApi: true }
                }
            ],
            summary: "Send an RCS reaction or a separately gated classic iMessage tapback on exact part zero",
            handler: async (_ctx, input) => {
                // An optional tempGuid joins the send-message retry ledger (withIdempotency, under its own
                // "send-reaction" fingerprint), so a retried tapback replays its first answer instead of
                // sending again. Without one the request runs exactly as before. RCS reactions are not
                // keyed: their dispatch outcome is owned by MessagingGateway, so a key is refused there.
                validateSendAttemptInput(input.tempGuid, undefined);
                if (input.tempGuid) {
                    if (isRcsChatGuid(input.chatGuid)) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            "tempGuid is supported only for iMessage reactions"
                        );
                    }
                    requireDurableSendLedger(deps, "durable iMessage reaction retry protection is unavailable");
                }
                return withIdempotency(deps, input.tempGuid, "send-reaction", input, async lease => {
                    if (!isRcsChatGuid(input.chatGuid)) {
                        // chat.db must prove the exact iMessage chat and that the target message belongs to it
                        // before anything reaches the helper (review A03). An FP-006 tapback the switches allow
                        // may be a group or one-to-one chat and answers with the restored errors; every other
                        // iMessage reaction is the classic one-to-one path (the input schema allows nothing
                        // else) and answers with the reaction errors. A failed read can't prove it.
                        const restored = deps.sender.restored?.tapback?.canSend(input) === true;
                        const kind = restored ? restoredChatKind(input.chatGuid) : "direct";
                        let row: Record<string, unknown> | undefined;
                        let targetInChat: boolean;
                        try {
                            row = deps.chatReader.getChatByGuid(input.chatGuid);
                            targetInChat =
                                deps.chatReader.hasMessageInChat?.(input.chatGuid, input.messageGuid) === true;
                        } catch {
                            throw restored
                                ? new IMessageRestoredSendUnavailableError()
                                : new IMessageReactionUnavailableError();
                        }
                        if (kind === undefined || !isExactIMessageChat(row, input.chatGuid, kind) || !targetInChat) {
                            throw restored
                                ? new IMessageRestoredSendInvalidTargetError()
                                : new IMessageReactionInvalidTargetError();
                        }
                    }
                    // A disconnected classic helper throws IMessageReactionUnavailableError (typed 503, nothing
                    // dispatched); a helper input refusal or an unknown outcome surfaces unchanged.
                    try {
                        lease?.retainSuccessFor(IMESSAGE_REACTION_REPLAY_TTL_MS);
                        return requirePerformedMessagingReaction(
                            await messagingGateway.sendReaction({
                                chatGuid: input.chatGuid,
                                messageGuid: input.messageGuid,
                                reactionType: input.reactionType,
                                reactionEmoji: input.reactionEmoji,
                                partIndex: input.partIndex
                            })
                        );
                    } catch (error) {
                        // Keyed only: a tapback that may have been sent holds its key, so a retry answers
                        // idempotency_outcome_unknown and is never dispatched again. A proven non-send
                        // (invalid target, refused, unavailable) frees the key, as for message sends.
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        })
    ];
}
