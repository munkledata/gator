/**
 * The operations that change a message already sent: edit, unsend, remote-delete and the retired
 * delete-message. There are two builders because buildActionOperations keeps the published order, in
 * which delete-message is the last action operation.
 */
import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation } from "../Operation";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import { isRcsMessageTargetGuid } from "../../rcs/rcsProviderIdentity";
import { isExactIMessageChat } from "../../data/imessage/exactIMessageChat";
import { restoredChatKind } from "../../private-api/IMessageRestoredFeatures";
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
    SendResultSchema,
    IMESSAGE_EDIT_ERRORS,
    IMESSAGE_UNSEND_ERRORS,
    IMESSAGE_REMOTE_DELETE_ERRORS,
    UnsentResultSchema,
    IMessageRemoteDeleteResultSchema,
    DeletedResultSchema,
    UNSUPPORTED_RCS_ACTION_ERRORS,
    UnsupportedRcsActionError
} from "./actionOperationContracts";
import type { ActionHelpers, ActionOperationDeps } from "./actionOperationHelpers";

/** edit-message, unsend-message and remote-delete-message, in that order. */
export function buildMessageChangeOperations(deps: ActionOperationDeps, helpers: ActionHelpers): Operation[] {
    const { now } = helpers;
    return [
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
                // FP-006: a group edit uses its own command, only while its switch is on.
                const groupEdit =
                    restoredChatKind(input.chatGuid) === "group" &&
                    deps.sender.restored?.groupEdit?.isConnected() === true;
                const edit = groupEdit ? deps.sender.restored?.groupEdit : deps.imessageEdit;
                if (!edit?.isConnected()) throw new IMessageEditUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible =
                        deps.chatReader.isMessageEligibleForEdit?.(
                            input.chatGuid,
                            input.guid,
                            now(),
                            groupEdit ? "group" : "direct"
                        ) === true;
                } catch {
                    throw new IMessageEditUnavailableError();
                }
                if (!isExactIMessageChat(chat, input.chatGuid, groupEdit ? "group" : "direct") || !eligible) {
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
                const groupUnsend =
                    restoredChatKind(input.chatGuid) === "group" &&
                    deps.sender.restored?.groupUnsend?.isConnected() === true;
                const unsend = groupUnsend ? deps.sender.restored?.groupUnsend : deps.imessageUnsend;
                if (!unsend?.isConnected()) throw new IMessageUnsendUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible =
                        deps.chatReader.isMessageEligibleForUnsend?.(
                            input.chatGuid,
                            input.guid,
                            now(),
                            groupUnsend ? "group" : "direct"
                        ) === true;
                } catch {
                    throw new IMessageUnsendUnavailableError();
                }
                if (!isExactIMessageChat(chat, input.chatGuid, groupUnsend ? "group" : "direct") || !eligible) {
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
                    !isValidIMessageRemoteDeleteChatGuid(
                        input.chatGuid,
                        deps.sender.restored?.gate.acceptsAnyGroupPrefix() === true
                    ) ||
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
        })
    ];
}

/** The retired delete-message compatibility route, the last action operation in the published order. */
export function buildRetiredMessageDeleteOperations(helpers: ActionHelpers): Operation[] {
    const { messagingGateway, requirePerformedIMessageOnlyMutation } = helpers;
    return [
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
