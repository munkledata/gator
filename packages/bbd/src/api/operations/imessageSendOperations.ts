/**
 * The four send-imessage-* operations: one allowlisted effect, mentions in a proven group, formatted
 * text, and plain text answered with the native message ID. Each goes through its own dedicated
 * iMessage helper command.
 */
import { z } from "zod";
import { restoredChatKind } from "../../private-api/IMessageRestoredFeatures";
import { defineContractOperation, type Operation } from "../Operation";
import { IdempotencyCacheError } from "../../messaging/IdempotencyCache";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
import {
    IMESSAGE_EFFECT_IDS,
    IMESSAGE_EFFECT_REPLAY_TTL_MS,
    IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES,
    IMessageEffectInvalidTargetError,
    IMessageEffectOutcomeUnknownError,
    IMessageEffectUnavailableError
} from "../../private-api/IMessageEffectSender";
import {
    areValidIMessageMentionRanges,
    IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES,
    IMESSAGE_MENTION_MAX_RANGES,
    IMESSAGE_MENTION_REPLAY_TTL_MS,
    IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES,
    isValidIMessageMentionAddress,
    isValidIMessageMentionChatGuid,
    isValidIMessageMentionMessage,
    IMessageMentionInvalidTargetError,
    IMessageMentionOutcomeUnknownError,
    IMessageMentionUnavailableError
} from "../../private-api/IMessageMentionSender";
import {
    areValidIMessageFormattedRanges,
    IMESSAGE_FORMATTED_MAX_RANGES,
    IMESSAGE_FORMATTED_REPLAY_TTL_MS,
    IMESSAGE_FORMATTED_STYLES,
    IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES,
    isValidIMessageFormattedChatGuid,
    isValidIMessageFormattedMessage,
    IMessageFormattedInvalidTargetError,
    IMessageFormattedOutcomeUnknownError,
    IMessageFormattedUnavailableError
} from "../../private-api/IMessageFormattedSender";
import {
    IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES,
    IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS,
    isValidIMessageTextAcknowledgement,
    isValidIMessageTextChatGuid,
    isValidIMessageTextMessage,
    IMessageTextInvalidTargetError,
    IMessageTextOutcomeUnknownError,
    IMessageTextRejectedError,
    IMessageTextUnavailableError
} from "../../private-api/IMessageTextSender";
import {
    RequiredTempGuidSchema,
    IMessageTextResultSchema,
    NarrowSendResultSchema,
    IMESSAGE_EFFECT_ERRORS,
    IMESSAGE_MENTION_ERRORS,
    IMESSAGE_FORMATTED_MESSAGE_ERRORS,
    IMESSAGE_PLAIN_TEXT_ERRORS,
    actionOperationErrors
} from "./actionOperationContracts";
import {
    requireDurableSendLedger,
    validateSendAttemptInput,
    withIdempotency,
    type ActionOperationDeps
} from "./actionOperationHelpers";

/** send-imessage-effect, -mention, -formatted-message and -text, in that order. */
export function buildIMessageSendOperations(deps: ActionOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "send-imessage-effect",
            method: "POST",
            path: "/api/v1/message/effect",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z
                        .string()
                        .refine(value => value.trim().length > 0 && !value.includes("\0"), {
                            message: "message must contain non-NUL text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `message must be valid UTF-8 up to ${IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    effectId: z.enum(IMESSAGE_EFFECT_IDS),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: NarrowSendResultSchema,
            errors: actionOperationErrors("send-imessage-effect", IMESSAGE_EFFECT_ERRORS),
            summary: "Send plain text with one allowlisted effect through the dedicated existing-chat iMessage helper",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage effect retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-imessage-effect", input, async lease => {
                    // FP-006: a group effect uses its own command, only while its switch is on.
                    const groupEffect =
                        restoredChatKind(input.chatGuid) === "group" &&
                        deps.sender.restored?.groupEffect?.isConnected() === true;
                    if (
                        (!groupEffect && !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid)) ||
                        /\p{Cc}/u.test(input.chatGuid) ||
                        Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                        Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid
                    ) {
                        throw new IMessageEffectInvalidTargetError();
                    }

                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageEffectUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.chatGuid, groupEffect ? "group" : "direct")) {
                        throw new IMessageEffectInvalidTargetError();
                    }

                    const effects = groupEffect ? deps.sender.restored?.groupEffect : deps.imessageEffect;
                    if (!effects?.isConnected()) throw new IMessageEffectUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_EFFECT_REPLAY_TTL_MS);
                        const result = await effects.sendEffect({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            effectId: input.effectId
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageEffectOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-mention",
            method: "POST",
            path: "/api/v1/message/mention",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageMentionMessage, {
                        message: `message must be nonblank UTF-8 up to ${IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES} bytes and contain no disallowed controls`
                    }),
                    mentions: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().safe().min(0),
                                    length: z.number().int().safe().min(1),
                                    address: z.string().refine(isValidIMessageMentionAddress, {
                                        message: `address must be exact control-free UTF-8 up to ${IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES} bytes`
                                    })
                                })
                                .strict()
                        )
                        .min(1)
                        .max(IMESSAGE_MENTION_MAX_RANGES),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict()
                .superRefine((input, context) => {
                    if (!areValidIMessageMentionRanges(input.message, input.mentions)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["mentions"],
                            message:
                                "mentions must be sorted, non-overlapping UTF-16 ranges on complete grapheme boundaries"
                        });
                    }
                }),
            outputSchema: NarrowSendResultSchema,
            errors: actionOperationErrors("send-imessage-mention", IMESSAGE_MENTION_ERRORS),
            summary: "Send bounded mentions to one proven existing iMessage group through the dedicated helper",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable iMessage mention retry protection is unavailable");
                return withIdempotency(deps, input.tempGuid, "send-imessage-mention", input, async lease => {
                    if (
                        !isValidIMessageMentionChatGuid(
                            input.chatGuid,
                            deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
                        )
                    ) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageMentionUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.chatGuid, "group")) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    const rowId = chat["ROWID"];
                    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
                        throw new IMessageMentionUnavailableError();
                    }

                    let participantAddresses: Set<string>;
                    try {
                        const participantMap = deps.chatReader.getParticipants([rowId]);
                        const participantRows = participantMap instanceof Map ? participantMap.get(rowId) : undefined;
                        if (!Array.isArray(participantRows)) throw new IMessageMentionUnavailableError();

                        participantAddresses = new Set<string>();
                        for (const participant of participantRows) {
                            if (
                                participant === null ||
                                typeof participant !== "object" ||
                                Array.isArray(participant) ||
                                !isValidIMessageMentionAddress(participant["id"]) ||
                                participant["service"] !== "iMessage" ||
                                participantAddresses.has(participant["id"])
                            ) {
                                throw new IMessageMentionUnavailableError();
                            }
                            participantAddresses.add(participant["id"]);
                        }
                        if (participantAddresses.size < 2) throw new IMessageMentionUnavailableError();
                    } catch (error) {
                        if (error instanceof IMessageMentionUnavailableError) throw error;
                        throw new IMessageMentionUnavailableError();
                    }

                    if (input.mentions.some(mention => !participantAddresses.has(mention.address))) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    const mentions = deps.imessageMention;
                    if (!mentions?.isConnected()) throw new IMessageMentionUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_MENTION_REPLAY_TTL_MS);
                        const result = await mentions.sendMention({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            mentions: input.mentions
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageMentionOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-formatted-message",
            method: "POST",
            path: "/api/v1/message/formatted",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageFormattedMessage, {
                        message: `message must be nonblank UTF-8 up to ${IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES} bytes and contain no disallowed controls`
                    }),
                    textFormatting: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().safe().min(0),
                                    length: z.number().int().safe().min(1),
                                    styles: z
                                        .array(z.enum(IMESSAGE_FORMATTED_STYLES))
                                        .min(1)
                                        .max(IMESSAGE_FORMATTED_STYLES.length)
                                })
                                .strict()
                        )
                        .min(1)
                        .max(IMESSAGE_FORMATTED_MAX_RANGES),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict()
                .superRefine((input, context) => {
                    if (!areValidIMessageFormattedRanges(input.message, input.textFormatting)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["textFormatting"],
                            message:
                                "textFormatting must contain sorted, non-overlapping UTF-16 ranges on complete grapheme boundaries with unique canonical styles"
                        });
                    }
                }),
            outputSchema: NarrowSendResultSchema,
            errors: actionOperationErrors("send-imessage-formatted-message", IMESSAGE_FORMATTED_MESSAGE_ERRORS),
            summary: "Send bounded formatted text to one proven existing iMessage chat",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable formatted iMessage retry protection is unavailable");
                return withIdempotency(deps, input.tempGuid, "send-imessage-formatted-message", input, async lease => {
                    // A group uses its own helper command, only while its switch is on.
                    const groupFormatted =
                        restoredChatKind(input.chatGuid) === "group" &&
                        deps.sender.restored?.groupFormatted?.isConnected() === true;
                    if (!groupFormatted && !isValidIMessageFormattedChatGuid(input.chatGuid)) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageFormattedUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.chatGuid, groupFormatted ? "group" : "direct")) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    const formatted = groupFormatted ? deps.sender.restored?.groupFormatted : deps.imessageFormatted;
                    if (!formatted?.isConnected()) throw new IMessageFormattedUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_FORMATTED_REPLAY_TTL_MS);
                        const result = await formatted.sendFormatted({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            textFormatting: input.textFormatting
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageFormattedOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-text",
            method: "POST",
            path: "/api/v1/message/imessage-text",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageTextMessage, {
                        message: `message must be nonblank plain UTF-8 up to ${IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES} bytes`
                    }),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageTextResultSchema,
            errors: actionOperationErrors("send-imessage-text", IMESSAGE_PLAIN_TEXT_ERRORS),
            summary: "Send plain text to one proven existing one-to-one iMessage chat and acknowledge its native UUID",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable plain iMessage retry protection is unavailable");
                return withIdempotency(deps, input.tempGuid, "send-imessage-text", input, async lease => {
                    if (!isValidIMessageTextChatGuid(input.chatGuid)) throw new IMessageTextInvalidTargetError();
                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageTextUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.chatGuid, "direct")) {
                        throw new IMessageTextInvalidTargetError();
                    }
                    const plainText = deps.imessageText;
                    if (!plainText?.isConnected()) throw new IMessageTextUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS);
                        const result = await plainText.sendText({ chatGuid: input.chatGuid, message: input.message });
                        // A malformed adapter acknowledgement is still post-dispatch uncertainty.
                        if (!isValidIMessageTextAcknowledgement(result.guid) || result.guid === input.tempGuid) {
                            throw new IMessageTextOutcomeUnknownError();
                        }
                        return { guid: result.guid, tempGuid: input.tempGuid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (
                            error instanceof IMessageTextInvalidTargetError ||
                            error instanceof IMessageTextUnavailableError ||
                            error instanceof IMessageTextRejectedError
                        )
                            throw error;
                        // Only the reviewed pre-dispatch classes above may release this key. A
                        // future adapter fault or malformed result can occur after native send.
                        lease?.retainRejection();
                        throw error instanceof IMessageTextOutcomeUnknownError
                            ? error
                            : new IMessageTextOutcomeUnknownError();
                    }
                });
            }
        })
    ];
}
