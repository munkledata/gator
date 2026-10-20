import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation } from "../Operation";
import {
    createActionHelpers,
    requireDurableSendLedger,
    validateSendAttemptInput,
    withIdempotency,
    type ActionOperationDeps
} from "./actionOperationHelpers";
import { buildSendOperations } from "./sendOperations";
import { buildIMessageSendOperations } from "./imessageSendOperations";
import { IdempotencyCacheError, IdempotencyOutcomeUnknownError } from "../../messaging/IdempotencyCache";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import { isRcsMessageTargetGuid } from "../../rcs/rcsProviderIdentity";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
import {
    IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES,
    IMessageEditInvalidTargetError,
    IMessageEditUnavailableError
} from "../../private-api/IMessageEditSender";
import {
    IMessageUnsendInvalidTargetError,
    IMessageUnsendUnavailableError
} from "../../private-api/IMessageUnsendSender";
import {
    isValidIMessageRemoteDeleteChatGuid,
    isValidIMessageRemoteDeleteMessageGuid,
    IMessageRemoteDeleteInvalidTargetError,
    IMessageRemoteDeleteUnavailableError
} from "../../private-api/IMessageRemoteDeleteSender";
import {
    IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES,
    IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS,
    IMessageGroupRenameInvalidTargetError,
    IMessageGroupRenameOutcomeUnknownError,
    IMessageGroupRenameUnavailableError
} from "../../private-api/IMessageGroupRenameSender";
import {
    assertExistingIMessageGroupPhotoTarget,
    IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS,
    IMessageGroupPhotoOutcomeUnknownError,
    IMessageGroupPhotoUnavailableError
} from "../../private-api/IMessageGroupPhotoSender";
import {
    assertIMessageGroupParticipantCandidate,
    IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS,
    IMessageGroupParticipantAddInvalidTargetError,
    IMessageGroupParticipantAddOutcomeUnknownError,
    IMessageGroupParticipantAddUnavailableError,
    IMessageGroupParticipantAddressSchema,
    proveExistingIMessageGroupParticipantRoster
} from "../../private-api/IMessageGroupParticipantAdder";
import {
    assertIMessageGroupParticipantRemovalCandidate,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS,
    IMessageGroupParticipantRemoveOutcomeUnknownError,
    IMessageGroupParticipantRemoveUnavailableError,
    proveExistingIMessageGroupParticipantRemovalRoster
} from "../../private-api/IMessageGroupParticipantRemover";
import {
    IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS,
    IMessageGroupLeaveOutcomeUnknownError,
    IMessageGroupLeaveUnavailableError,
    proveExistingIMessageGroupLeaveRoster
} from "../../private-api/IMessageGroupLeaver";
import {
    RCS_EXAMPLE_CHAT_GUID,
    RequiredTempGuidSchema,
    SendResultSchema,
    IMessageGroupRenameResultSchema,
    IMessageGroupPhotoRemoveResultSchema,
    IMessageGroupParticipantAddResultSchema,
    IMessageGroupParticipantRemoveResultSchema,
    IMessageGroupLeaveResultSchema,
    StartedTypingResultSchema,
    StoppedTypingResultSchema,
    IMESSAGE_TYPING_ERRORS,
    IMESSAGE_READ_STATE_ERRORS,
    IMESSAGE_EDIT_ERRORS,
    IMESSAGE_UNSEND_ERRORS,
    IMESSAGE_REMOTE_DELETE_ERRORS,
    IMESSAGE_GROUP_RENAME_ERRORS,
    IMESSAGE_GROUP_PHOTO_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS,
    IMESSAGE_GROUP_LEAVE_ERRORS,
    ReadResultSchema,
    UnsentResultSchema,
    IMessageRemoteDeleteResultSchema,
    UnreadResultSchema,
    DeletedResultSchema,
    UNSUPPORTED_RCS_ACTION_ERRORS,
    actionOperationErrors,
    UnsupportedRcsActionError
} from "./actionOperationContracts";
// Re-exported because src/index.ts and test/actionOperations.test.ts get these two from this file.
export { ACTION_OPERATION_ERROR_CAPABILITIES, UNSUPPORTED_RCS_ACTION_ERRORS } from "./actionOperationContracts";
// Re-exported because composeOperationRegistry.ts, src/index.ts and several tests get these from this file.
export type { ActionOperationDeps, ChatBackReader, RcsChatCache } from "./actionOperationHelpers";
export { buildMentionParts, type MentionRange } from "./sendOperations";

/**
 * The write/action operations — send, react, typing, mark-read, edit, unsend —
 * the legacy `actions.ts` / socket handlers, defined once on the Phase 4 layer and
 * routed through the messaging gateway. Production supports AppleScript for plain iMessage text,
 * dedicated narrow edit/unsend adapters, and the reviewed RCS sidecar where applicable. Other
 * retained helper-only compatibility actions fail closed because the broad transport is retired.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    const helpers = createActionHelpers(deps);
    const {
        now,
        messagingGateway,
        setIMessageTyping,
        setIMessageReadState,
        requirePerformedMessagingMutation,
        requirePerformedIMessageOnlyMutation
    } = helpers;
    return [
        ...buildSendOperations(deps, helpers),
        ...buildIMessageSendOperations(deps),
        defineContractOperation({
            name: "start-typing",
            method: "POST",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: StartedTypingResultSchema,
            errors: actionOperationErrors("start-typing", IMESSAGE_TYPING_ERRORS),
            examples: [
                {
                    name: "rcs-typing-started",
                    input: { guid: RCS_EXAMPLE_CHAT_GUID },
                    output: { typing: true }
                }
            ],
            summary: "Start RCS typing or separately gated typing in an existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setTyping(input.guid, true));
                } else {
                    await setIMessageTyping(input.guid, true);
                }
                return { typing: true as const };
            }
        }),
        defineContractOperation({
            name: "stop-typing",
            method: "DELETE",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: StoppedTypingResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["stop-typing"], ...IMESSAGE_TYPING_ERRORS],
            summary: "Stop separately gated typing in an existing one-to-one iMessage chat; RCS stop is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setTyping(input.guid, false));
                } else {
                    await setIMessageTyping(input.guid, false);
                }
                return { typing: false as const };
            }
        }),
        defineContractOperation({
            name: "mark-chat-read",
            method: "POST",
            path: "/api/v1/chat/:guid/read",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: ReadResultSchema,
            errors: actionOperationErrors("mark-chat-read", IMESSAGE_READ_STATE_ERRORS),
            examples: [
                {
                    name: "rcs-marked-read",
                    input: { guid: RCS_EXAMPLE_CHAT_GUID },
                    output: { read: true }
                }
            ],
            summary:
                "Mark an RCS chat read or use the separately gated read state of an existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setReadState(input.guid, true));
                } else {
                    await setIMessageReadState(input.guid, true);
                }
                return { read: true as const };
            }
        }),
        defineContractOperation({
            name: "edit-message",
            method: "POST",
            path: "/api/v1/message/:guid/edit",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1),
                    editedText: z
                        .string()
                        .refine(value => value.trim().length > 0 && !value.includes("\0"), {
                            message: "editedText must contain non-NUL text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `editedText must be valid UTF-8 up to ${IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    partIndex: z.literal(0).optional()
                })
                .strict(),
            outputSchema: SendResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["edit-message"], ...IMESSAGE_EDIT_ERRORS],
            summary:
                "Edit one recent part-zero plain-text message through the dedicated iMessage helper; RCS is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.chatGuid) || isRcsMessageTargetGuid(input.guid)) {
                    throw new UnsupportedRcsActionError("edit-message");
                }
                const edit = deps.imessageEdit;
                if (!edit?.isConnected()) throw new IMessageEditUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible = deps.chatReader.isMessageEligibleForEdit?.(input.chatGuid, input.guid, now()) === true;
                } catch {
                    throw new IMessageEditUnavailableError();
                }
                if (!isExactIMessageChat(chat, input.chatGuid, "direct") || !eligible) {
                    throw new IMessageEditInvalidTargetError();
                }

                const result = await edit.editMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    editedText: input.editedText,
                    partIndex: 0
                });
                return { guid: result.guid, viaPrivateApi: true as const };
            }
        }),
        defineContractOperation({
            name: "unsend-message",
            method: "POST",
            path: "/api/v1/message/:guid/unsend",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1),
                    partIndex: z.literal(0).optional()
                })
                .strict(),
            outputSchema: UnsentResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["unsend-message"], ...IMESSAGE_UNSEND_ERRORS],
            summary:
                "Unsend one recent part-zero plain-text message through the dedicated iMessage helper; RCS is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.chatGuid) || isRcsMessageTargetGuid(input.guid)) {
                    throw new UnsupportedRcsActionError("unsend-message");
                }
                const unsend = deps.imessageUnsend;
                if (!unsend?.isConnected()) throw new IMessageUnsendUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible = deps.chatReader.isMessageEligibleForUnsend?.(input.chatGuid, input.guid, now()) === true;
                } catch {
                    throw new IMessageUnsendUnavailableError();
                }
                if (!isExactIMessageChat(chat, input.chatGuid, "direct") || !eligible) {
                    throw new IMessageUnsendInvalidTargetError();
                }

                const result = await unsend.unsendMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    partIndex: 0
                });
                return { unsent: true as const, guid: result.guid };
            }
        }),
        defineContractOperation({
            name: "remote-delete-message",
            method: "POST",
            path: "/api/v1/message/:guid/remote-delete",
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1)
                })
                .strict(),
            outputSchema: IMessageRemoteDeleteResultSchema,
            errors: IMESSAGE_REMOTE_DELETE_ERRORS,
            summary:
                "Delete one whole message from Mac Messages history; this is not unsend and may sync through Messages in iCloud",
            handler: async (_ctx, input) => {
                if (
                    !isValidIMessageRemoteDeleteChatGuid(input.chatGuid) ||
                    !isValidIMessageRemoteDeleteMessageGuid(input.guid) ||
                    isRcsChatGuid(input.chatGuid) ||
                    isRcsMessageTargetGuid(input.guid)
                ) {
                    throw new IMessageRemoteDeleteInvalidTargetError();
                }

                const remoteDelete = deps.imessageRemoteDelete;
                if (!remoteDelete?.isConnected()) throw new IMessageRemoteDeleteUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let exactMessageInChat: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    exactMessageInChat = deps.chatReader.hasMessageInChat?.(input.chatGuid, input.guid) === true;
                } catch {
                    throw new IMessageRemoteDeleteUnavailableError();
                }
                if (!isExactIMessageChat(chat, input.chatGuid, "direct-or-group") || !exactMessageInChat) {
                    throw new IMessageRemoteDeleteInvalidTargetError();
                }

                const result = await remoteDelete.deleteMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid
                });
                return { deleted: true as const, guid: result.guid };
            }
        }),
        defineContractOperation({
            name: "rename-imessage-group",
            method: "POST",
            path: "/api/v1/chat/:guid/rename",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    displayName: z
                        .string()
                        .refine(value => value.trim().length > 0 && !/\p{Cc}/u.test(value), {
                            message: "displayName must contain non-control text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `displayName must be valid UTF-8 up to ${IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupRenameResultSchema,
            errors: actionOperationErrors("rename-imessage-group", IMESSAGE_GROUP_RENAME_ERRORS),
            summary: "Rename one exact existing iMessage group through the dedicated helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-rename retry protection is unavailable"
                    );
                }
                await withIdempotency(deps, input.tempGuid, "rename-imessage-group", input, async lease => {
                    if (
                        !/^iMessage;\+;.+$/s.test(input.guid) ||
                        /\p{Cc}/u.test(input.guid) ||
                        Buffer.byteLength(input.guid, "utf8") > 1024 ||
                        Buffer.from(input.guid, "utf8").toString("utf8") !== input.guid
                    ) {
                        throw new IMessageGroupRenameInvalidTargetError();
                    }

                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.guid,
                        () => new IMessageGroupRenameUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.guid, "group")) {
                        throw new IMessageGroupRenameInvalidTargetError();
                    }

                    const rename = deps.imessageGroupRename;
                    if (!rename?.isConnected()) throw new IMessageGroupRenameUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS);
                        const result = await rename.renameGroup({
                            chatGuid: input.guid,
                            displayName: input.displayName
                        });
                        if (result.guid !== input.guid || result.displayName !== input.displayName) {
                            throw new IMessageGroupRenameOutcomeUnknownError();
                        }
                        return { groupRenameAccepted: true as const };
                    } catch (error) {
                        if (error instanceof IMessageGroupRenameOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
                // Persist only a non-sensitive operation marker. The request fingerprint proves
                // the exact guid/name pair, so a replay can safely rebuild the public ack without
                // retaining the user's group name in the send ledger.
                return {
                    renamed: true as const,
                    guid: input.guid,
                    displayName: input.displayName
                };
            }
        }),
        defineContractOperation({
            name: "add-imessage-group-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participants/add",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    address: IMessageGroupParticipantAddressSchema,
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupParticipantAddResultSchema,
            errors: actionOperationErrors("add-imessage-group-participant", IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS),
            summary: "Add one reachable non-local participant to an exact existing iMessage group",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable iMessage group-participant retry protection is unavailable");

                try {
                    await withIdempotency(
                        deps,
                        input.tempGuid,
                        "add-imessage-group-participant",
                        input,
                        async lease => {
                            const adder = deps.imessageGroupParticipantAdd;
                            const availability = deps.imessageAvailability;
                            const accountStatus = deps.imessageAccountStatus;
                            if (
                                !adder?.isConnected() ||
                                !availability?.isConnected() ||
                                !accountStatus?.isConnected()
                            ) {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }

                            const expectedParticipants = proveExistingIMessageGroupParticipantRoster(
                                deps.chatReader,
                                input.guid
                            );
                            let vettedAliases: string[];
                            try {
                                vettedAliases = (await accountStatus.read()).vettedAliases;
                            } catch {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }
                            assertIMessageGroupParticipantCandidate(input.address, expectedParticipants, vettedAliases);

                            let available: boolean;
                            try {
                                available = await availability.check(input.address);
                            } catch {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }
                            if (!available) throw new IMessageGroupParticipantAddInvalidTargetError();

                            try {
                                lease?.retainSuccessFor(IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS);
                                const result = await adder.addParticipant({
                                    chatGuid: input.guid,
                                    address: input.address,
                                    expectedParticipants
                                });
                                if (result.guid !== input.guid || result.address !== input.address) {
                                    throw new IMessageGroupParticipantAddOutcomeUnknownError();
                                }
                                return { viaPrivateApi: true as const };
                            } catch (error) {
                                if (error instanceof IMessageGroupParticipantAddOutcomeUnknownError) {
                                    lease?.retainRejection();
                                }
                                throw error;
                            }
                        }
                    );
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupParticipantAddOutcomeUnknownError();
                    }
                    throw error;
                }

                return { added: true as const, guid: input.guid, address: input.address };
            }
        }),
        defineContractOperation({
            name: "remove-imessage-group-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participants/remove",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    address: IMessageGroupParticipantAddressSchema,
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupParticipantRemoveResultSchema,
            errors: actionOperationErrors(
                "remove-imessage-group-participant",
                IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS
            ),
            summary: "Remove one existing non-local participant from an exact iMessage group",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable iMessage group-participant retry protection is unavailable");

                try {
                    await withIdempotency(
                        deps,
                        input.tempGuid,
                        "remove-imessage-group-participant",
                        input,
                        async lease => {
                            const remover = deps.imessageGroupParticipantRemove;
                            const accountStatus = deps.imessageAccountStatus;
                            if (!remover?.isConnected() || !accountStatus?.isConnected()) {
                                throw new IMessageGroupParticipantRemoveUnavailableError();
                            }

                            const expectedParticipants = proveExistingIMessageGroupParticipantRemovalRoster(
                                deps.chatReader,
                                input.guid
                            );
                            let vettedAliases: string[];
                            try {
                                vettedAliases = (await accountStatus.read()).vettedAliases;
                            } catch {
                                throw new IMessageGroupParticipantRemoveUnavailableError();
                            }
                            assertIMessageGroupParticipantRemovalCandidate(
                                input.address,
                                expectedParticipants,
                                vettedAliases
                            );

                            try {
                                lease?.retainSuccessFor(IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS);
                                const result = await remover.removeParticipant({
                                    chatGuid: input.guid,
                                    address: input.address,
                                    expectedParticipants
                                });
                                if (result.guid !== input.guid || result.address !== input.address) {
                                    throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
                                }
                                return { viaPrivateApi: true as const };
                            } catch (error) {
                                if (error instanceof IMessageGroupParticipantRemoveOutcomeUnknownError) {
                                    lease?.retainRejection();
                                }
                                throw error;
                            }
                        }
                    );
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
                    }
                    throw error;
                }

                return { removed: true as const, guid: input.guid, address: input.address };
            }
        }),
        // ── Narrow exact-group leave replacement ──────────────────────────────────
        defineContractOperation({
            name: "leave-chat",
            method: "POST",
            path: "/api/v1/chat/:guid/leave",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupLeaveResultSchema,
            errors: actionOperationErrors("leave-chat", [
                UNSUPPORTED_RCS_ACTION_ERRORS["leave-chat"],
                ...IMESSAGE_GROUP_LEAVE_ERRORS
            ]),
            summary: "Leave one exact existing iMessage group through the dedicated helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                // Retain the explicit public RCS refusal even when the durable iMessage ledger is absent.
                if (isRcsChatGuid(input.guid)) throw new UnsupportedRcsActionError("leave-chat");
                requireDurableSendLedger(deps, "durable iMessage group-leave retry protection is unavailable");

                try {
                    await withIdempotency(deps, input.tempGuid, "leave-chat", input, async lease => {
                        const leaver = deps.imessageGroupLeave;
                        if (!leaver?.isConnected()) throw new IMessageGroupLeaveUnavailableError();
                        const expectedParticipants = proveExistingIMessageGroupLeaveRoster(deps.chatReader, input.guid);

                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS);
                            const result = await leaver.leaveGroup({
                                chatGuid: input.guid,
                                expectedParticipants
                            });
                            if (result.guid !== input.guid) throw new IMessageGroupLeaveOutcomeUnknownError();
                            // The request fingerprint binds this marker to the exact path guid and tempGuid.
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupLeaveOutcomeUnknownError) lease?.retainRejection();
                            throw error;
                        }
                    });
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupLeaveOutcomeUnknownError();
                    }
                    throw error;
                }

                return { left: true as const, guid: input.guid };
            }
        }),
        defineContractOperation({
            // The SET counterpart is the bounded multipart route in `groupIconRoutes.ts`.
            name: "remove-group-icon",
            method: "DELETE",
            path: "/api/v1/chat/:guid/icon",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupPhotoRemoveResultSchema,
            errors: [
                UNSUPPORTED_RCS_ACTION_ERRORS["remove-group-icon"],
                ...actionOperationErrors("remove-group-icon", IMESSAGE_GROUP_PHOTO_ERRORS)
            ],
            summary: "Remove the photo from one proven existing iMessage group through the dedicated helper",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) throw new UnsupportedRcsActionError("remove-group-icon");
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable iMessage group-photo retry protection is unavailable");
                try {
                    await withIdempotency(deps, input.tempGuid, "remove-group-icon", input, async lease => {
                        assertExistingIMessageGroupPhotoTarget(deps.chatReader, input.guid);
                        const groupPhoto = deps.imessageGroupPhoto;
                        if (!groupPhoto?.isConnected()) throw new IMessageGroupPhotoUnavailableError();
                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS);
                            const result = await groupPhoto.removeGroupPhoto({ chatGuid: input.guid });
                            if (result.guid !== input.guid || result.operation !== "remove") {
                                throw new IMessageGroupPhotoOutcomeUnknownError();
                            }
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupPhotoOutcomeUnknownError) lease?.retainRejection();
                            throw error;
                        }
                    });
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupPhotoOutcomeUnknownError();
                    }
                    throw error;
                }
                return { removed: true as const, guid: input.guid, operation: "remove" as const };
            }
        }),
        defineContractOperation({
            name: "mark-chat-unread",
            method: "POST",
            path: "/api/v1/chat/:guid/unread",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: UnreadResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["mark-chat-unread"], ...IMESSAGE_READ_STATE_ERRORS],
            summary: "Mark an existing one-to-one iMessage chat unread; RCS mark-unread is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setReadState(input.guid, false));
                } else {
                    await setIMessageReadState(input.guid, false);
                }
                return { unread: true as const };
            }
        }),
        // ── Retired destructive Private API compatibility routes ────────────
        defineContractOperation({
            name: "delete-chat",
            method: "DELETE",
            path: "/api/v1/chat/:guid",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: DeletedResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["delete-chat"]],
            summary: "Retired Private API compatibility route for deleting an iMessage chat",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(await messagingGateway.deleteChat(input.guid));
                return { deleted: true as const };
            }
        }),
        defineContractOperation({
            name: "delete-message",
            method: "DELETE",
            path: "/api/v1/message/:guid",
            auth: true,
            // chatGuid remains required by the frozen legacy route contract.
            // The client sends it in the body or as ?chatGuid= — the router merges both into input.
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
            }),
            outputSchema: DeletedResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["delete-message"]],
            summary: "Retired Private API compatibility route for deleting an iMessage message",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(
                    await messagingGateway.deleteMessage({
                        chatGuid: input.chatGuid,
                        messageGuid: input.guid,
                        partIndex: input.partIndex
                    })
                );
                return { deleted: true as const };
            }
        })
    ];
}
