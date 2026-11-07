/**
 * The chat operations: typing, read and unread, the iMessage group changes (rename, add or remove a
 * participant, leave, remove the photo) and the retired delete-chat. There are two builders because
 * buildActionOperations keeps the published order, in which edit, unsend and remote-delete sit
 * between mark-chat-read and the group changes.
 */
import { z } from "zod";
import { matchesReviewedGroupGuidPrefix, restoredChatKind } from "../../private-api/IMessageRestoredFeatures";
import { defineContractOperation, type Operation } from "../Operation";
import { IdempotencyCacheError, IdempotencyOutcomeUnknownError } from "../../messaging/IdempotencyCache";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
import {
    IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES,
    IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS,
    IMessageGroupRenameInvalidTargetError,
    IMessageGroupRenameOutcomeUnknownError,
    IMessageGroupRenameUnavailableError
} from "../../private-api/IMessageGroupRenameSender";
import {
    IMessageGroupNameClearInvalidTargetError,
    IMessageGroupNameClearOutcomeUnknownError,
    IMessageGroupNameClearUnavailableError
} from "../../private-api/IMessageGroupNameClearSender";
import {
    IMESSAGE_GROUP_CREATE_MAX_ADDRESSES,
    IMESSAGE_GROUP_CREATE_MIN_ADDRESSES,
    IMESSAGE_GROUP_CREATE_REPLAY_TTL_MS,
    IMessageGroupCreateInvalidTargetError,
    IMessageGroupCreateOutcomeUnknownError,
    IMessageGroupCreateRecipientUnavailableError,
    IMessageGroupCreateUnavailableError,
    isDefiniteGroupCreateRefusal,
    isValidIMessageGroupCreateAddresses,
    type IMessageGroupCreateResult
} from "../../private-api/IMessageGroupCreateSender";
import { isValidIMessageTextMessage } from "../../private-api/IMessageTextSender";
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
    IMessageGroupRenameResultSchema,
    IMessageGroupNameClearResultSchema,
    IMessageGroupCreateResultSchema,
    IMessageGroupPhotoRemoveResultSchema,
    IMessageGroupParticipantAddResultSchema,
    IMessageGroupParticipantRemoveResultSchema,
    IMessageGroupLeaveResultSchema,
    StartedTypingResultSchema,
    StoppedTypingResultSchema,
    IMESSAGE_TYPING_ERRORS,
    IMESSAGE_READ_STATE_ERRORS,
    IMESSAGE_GROUP_RENAME_ERRORS,
    IMESSAGE_GROUP_NAME_CLEAR_ERRORS,
    IMESSAGE_GROUP_CREATE_ERRORS,
    IMESSAGE_GROUP_PHOTO_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS,
    IMESSAGE_GROUP_LEAVE_ERRORS,
    ReadResultSchema,
    UnreadResultSchema,
    UNSUPPORTED_RCS_ACTION_ERRORS,
    actionOperationErrors,
    UnsupportedRcsActionError
} from "./actionOperationContracts";
import {
    requireDurableSendLedger,
    validateSendAttemptInput,
    withIdempotency,
    type ActionHelpers,
    type ActionOperationDeps
} from "./actionOperationHelpers";

/** How long a group create waits for Messages to store the group, so the app's next read finds it. */
export const GROUP_CREATE_CHAT_DB_WAIT_MS = 5_000;
const GROUP_CREATE_CHAT_DB_POLL_MS = 100;

/**
 * Wait, at most GROUP_CREATE_CHAT_DB_WAIT_MS, for chat.db to show the group the helper made or
 * reused. It never throws: the group and its first message already exist, so a slow or failing
 * read only means the app picks the group up with its next sync.
 */
async function waitForGroupInChatDb(reader: ActionOperationDeps["chatReader"], guid: string): Promise<void> {
    const deadline = Date.now() + GROUP_CREATE_CHAT_DB_WAIT_MS;
    for (;;) {
        try {
            if (reader.getChatByGuid(guid) !== undefined) return;
        } catch {
            return;
        }
        if (Date.now() >= deadline) return;
        await new Promise<void>(resolve => setTimeout(resolve, GROUP_CREATE_CHAT_DB_POLL_MS));
    }
}

/** start-typing, stop-typing and mark-chat-read, in that order. */
export function buildTypingAndReadOperations(helpers: ActionHelpers): Operation[] {
    const { messagingGateway, setIMessageTyping, setIMessageReadState, requirePerformedMessagingMutation } = helpers;
    return [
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
        })
    ];
}

/**
 * rename-imessage-group, add- and remove-imessage-group-participant, leave-chat, remove-group-icon,
 * mark-chat-unread and the retired delete-chat, in that order. mark-chat-unread sits here, not with
 * mark-chat-read, because this is its place in the published order.
 */
export function buildGroupChatOperations(deps: ActionOperationDeps, helpers: ActionHelpers): Operation[] {
    const {
        messagingGateway,
        setIMessageReadState,
        requirePerformedMessagingMutation
    } = helpers;
    return [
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
                        // `any;+;` only while the running helper accepts it (an FP-006 build).
                        !matchesReviewedGroupGuidPrefix(
                            input.guid,
                            deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
                        ) ||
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
            name: "clear-imessage-group-name",
            method: "POST",
            path: "/api/v1/chat/:guid/rename/clear",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupNameClearResultSchema,
            errors: actionOperationErrors("clear-imessage-group-name", IMESSAGE_GROUP_NAME_CLEAR_ERRORS),
            summary: "Remove one exact existing iMessage group's name through the dedicated FP-006 helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group name-removal retry protection is unavailable"
                    );
                }
                try {
                    await withIdempotency(deps, input.tempGuid, "clear-imessage-group-name", input, async lease => {
                        // FP-006 only, so both group spellings are admitted (restoredChatKind bounds them).
                        if (restoredChatKind(input.guid) !== "group") {
                            throw new IMessageGroupNameClearInvalidTargetError();
                        }
                        const chat = readChatRowOrThrow(
                            deps.chatReader,
                            input.guid,
                            () => new IMessageGroupNameClearUnavailableError()
                        );
                        if (!isExactIMessageChat(chat, input.guid, "group")) {
                            throw new IMessageGroupNameClearInvalidTargetError();
                        }

                        const clear = deps.sender.restored?.groupNameClear;
                        if (!clear?.isConnected()) throw new IMessageGroupNameClearUnavailableError();
                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS);
                            const result = await clear.clearGroupName({ chatGuid: input.guid });
                            if (result.guid !== input.guid) throw new IMessageGroupNameClearOutcomeUnknownError();
                            return { groupNameClearAccepted: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupNameClearOutcomeUnknownError) lease?.retainRejection();
                            throw error;
                        }
                    });
                } catch (error) {
                    // The ledger keeps an unknown outcome and answers every later try with it; publish
                    // it as this route's own documented 409, as the participant routes do.
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupNameClearOutcomeUnknownError();
                    }
                    throw error;
                }
                return { cleared: true as const, guid: input.guid };
            }
        }),
        defineContractOperation({
            name: "create-imessage-group",
            method: "POST",
            path: "/api/v1/chat/new-group",
            auth: true,
            input: z
                .object({
                    addresses: z
                        .array(z.string())
                        .min(IMESSAGE_GROUP_CREATE_MIN_ADDRESSES)
                        .max(IMESSAGE_GROUP_CREATE_MAX_ADDRESSES),
                    message: z.string(),
                    tempGuid: RequiredTempGuidSchema
                })
                .strict(),
            outputSchema: IMessageGroupCreateResultSchema,
            errors: actionOperationErrors("create-imessage-group", IMESSAGE_GROUP_CREATE_ERRORS),
            summary:
                "Start (or reuse) one iMessage group with an exact set of people and send its first plain message through the dedicated FP-006 helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable iMessage group-create retry protection is unavailable");
                try {
                    return await withIdempotency(deps, input.tempGuid, "create-imessage-group", input, async lease => {
                        // The exact roster and text rules, as typed 400s (the helper checks them again).
                        if (
                            !isValidIMessageGroupCreateAddresses(input.addresses) ||
                            !isValidIMessageTextMessage(input.message)
                        ) {
                            throw new IMessageGroupCreateInvalidTargetError();
                        }
                        const create = deps.sender.restored?.groupCreate;
                        const availability = deps.imessageAvailability;
                        if (!create?.isConnected() || !availability?.isConnected()) {
                            throw new IMessageGroupCreateUnavailableError();
                        }
                        // The helper relies on the server to prove each person can receive iMessage first.
                        // One at a time: a stalled helper fails the first check, which ends the loop.
                        for (const address of input.addresses) {
                            let reachable: boolean;
                            try {
                                reachable = await availability.check(address);
                            } catch {
                                throw new IMessageGroupCreateUnavailableError();
                            }
                            if (!reachable) throw new IMessageGroupCreateRecipientUnavailableError();
                        }

                        let result: IMessageGroupCreateResult;
                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_CREATE_REPLAY_TTL_MS);
                            result = await create.createGroup({ addresses: input.addresses, message: input.message });
                        } catch (error) {
                            // Only the proven pre-dispatch refusals release the key; anything else may have sent.
                            if (isDefiniteGroupCreateRefusal(error)) throw error;
                            lease?.retainRejection();
                            throw error instanceof IMessageGroupCreateOutcomeUnknownError
                                ? error
                                : new IMessageGroupCreateOutcomeUnknownError();
                        }
                        await waitForGroupInChatDb(deps.chatReader, result.guid);
                        return { guid: result.guid, messageGuid: result.messageGuid, existing: result.existing };
                    });
                } catch (error) {
                    // The ledger keeps an unknown outcome and answers later tries with it; publish it
                    // as this route's own documented 409.
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupCreateOutcomeUnknownError();
                    }
                    throw error;
                }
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
                                input.guid,
                                deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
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
                                input.guid,
                                deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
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
                        const expectedParticipants = proveExistingIMessageGroupLeaveRoster(
                            deps.chatReader,
                            input.guid,
                            deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
                        );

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
                        assertExistingIMessageGroupPhotoTarget(
                            deps.chatReader,
                            input.guid,
                            deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
                        );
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
        })
    ];
}
