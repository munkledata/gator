import {
    messageDispatchMayHaveOccurred,
    type SendAttachmentFileInput,
    type MultipartPart,
    type SendAttachmentInput,
    type SendMultipartInput,
    type SendTextInput
} from "./MessageSender";
import { isRcsChatGuid, rcsChatGuid, rcsConversationIdFromGuid } from "../rcs/rcsMapping";
import { resolveOutboundReaction } from "../rcs/rcsReactions";
import {
    isRetryableRcsSendError,
    rcsSendErrorCode,
    type RcsPreparedMediaSendAttempt,
    type RcsPreparedMediaSendInput
} from "../rcs/RcsSender";
import type { RcsSidecarConversation } from "../rcs/rcsTypes";
import { createRcsAttemptCorrelation } from "../rcs/rcsAttemptCorrelation";

/** The `rcs-` message-guid prefix minted by `rcsMessageGuid`. */
const RCS_MESSAGE_GUID_PREFIX = "rcs-";

/** Minimal extension → MIME map for RCS media send (the sidecar requires a non-empty mimeType). */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    heic: "image/heic",
    mp4: "video/mp4",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    "3gp": "video/3gpp",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    caf: "audio/x-caf",
    amr: "audio/amr",
    pdf: "application/pdf",
    txt: "text/plain",
    vcf: "text/vcard"
};

/** Best-effort MIME from a file name; falls back to a generic binary type the sidecar accepts. */
function mimeFromName(name: string): string {
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
    return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isRcsMessageTargetGuid(guid: string): boolean {
    return guid.slice(0, RCS_MESSAGE_GUID_PREFIX.length).toLowerCase() === RCS_MESSAGE_GUID_PREFIX;
}

export interface MessagingReactionInput {
    chatGuid: string;
    messageGuid: string;
    reactionType: string;
    reactionEmoji?: string;
    partIndex?: number;
}

export interface MessagingNewChatInput {
    addresses: string[];
    message: string;
    service?: string;
    tempGuid?: string;
}

export interface MessagingSendResult {
    guid?: string;
    viaPrivateApi: boolean;
}

export interface IMessageMutationTransport {
    sendText(input: SendTextInput): Promise<MessagingSendResult>;
    sendMultipart(input: SendMultipartInput): Promise<MessagingSendResult>;
    sendAttachment(input: SendAttachmentInput): Promise<MessagingSendResult>;
    sendAttachmentFile(input: SendAttachmentFileInput): Promise<MessagingSendResult>;
    createChat(input: MessagingNewChatInput): Promise<{ guid: string }>;
    setTyping(chatGuid: string, active: boolean): Promise<void>;
    markRead(chatGuid: string): Promise<void>;
    markUnread(chatGuid: string): Promise<void>;
    sendReaction(input: {
        chatGuid: string;
        messageGuid: string;
        reactionType: string;
        emoji?: string;
        partIndex?: number;
    }): Promise<MessagingSendResult>;
    editMessage(input: {
        chatGuid: string;
        messageGuid: string;
        editedText: string;
        backwardsCompatText?: string;
        partIndex?: number;
    }): Promise<MessagingSendResult>;
    unsendMessage(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex?: number;
    }): Promise<void>;
    renameChat(chatGuid: string, newName: string): Promise<void>;
    addParticipant(chatGuid: string, address: string): Promise<void>;
    removeParticipant(chatGuid: string, address: string): Promise<void>;
    leaveChat(chatGuid: string): Promise<void>;
    setGroupPhoto(chatGuid: string, filePath?: string): Promise<MessagingSendResult>;
    deleteChat(chatGuid: string): Promise<void>;
    deleteMessage(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex?: number;
    }): Promise<void>;
}

export interface RcsMutationTransport {
    sendText(conversationId: string, text: string, tempGuid?: string): Promise<{ tmpID: string }>;
    sendMedia(
        conversationId: string,
        text: string,
        fileName: string,
        mimeType: string,
        dataBase64: string,
        tempGuid?: string
    ): Promise<{ tmpID: string }>;
    sendPreparedMedia(input: RcsPreparedMediaSendInput): RcsPreparedMediaSendAttempt;
    getOrCreateConversation(address: string): Promise<RcsSidecarConversation>;
    setTyping(conversationId: string, active: boolean): Promise<void>;
    markRead(conversationId: string): Promise<void>;
    sendReaction(
        conversationId: string,
        messageId: string,
        emoji: string,
        action: "add" | "remove"
    ): Promise<unknown>;
}

export interface MessagingGatewayDependencies {
    imessageTransport: () => IMessageMutationTransport;
    rcsTransport: () => RcsMutationTransport | undefined;
    /** Live product gate. */
    rcsEnabled: () => boolean;
    /** Live child-process readiness gate. */
    rcsReady: () => boolean;
    /** Publish a newly resolved RCS conversation to the shared read cache. */
    cacheRcsConversation?: (conversation: RcsSidecarConversation) => void;
    /** Shared capacity for every in-memory RCS media relay. */
    mediaDispatchGate?: { acquire(encodedBytes: number): () => void };
    /** Report a detached RCS media failure using the caller's temporary message identity. */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string
    ) => void;
}

export type UnsupportedRcsActionName =
    | "stop-typing"
    | "mark-chat-unread"
    | "edit-message"
    | "unsend-message"
    | "rename-chat"
    | "update-participant"
    | "leave-chat"
    | "remove-group-icon"
    | "delete-chat"
    | "delete-message";

type IMessageOnlyActionName = Exclude<
    UnsupportedRcsActionName,
    "stop-typing" | "mark-chat-unread"
>;

export type MessagingMutationResult =
    | { kind: "performed"; transport: "imessage" | "rcs" }
    | { kind: "unavailable"; reason: "rcs-disabled-or-unwired" | "rcs-bridge-unavailable" }
    | { kind: "unsupported"; action: UnsupportedRcsActionName };

export type MessagingReactionResult =
    | { kind: "performed"; transport: "imessage" | "rcs"; result: MessagingSendResult }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>
    | { kind: "unsupported"; action: "send-reaction" };

export interface MessagingSendAttemptOwner {
    readonly attemptGuid: string;
    retainRejection(): void;
}

export type MessagingTextSendAdmission =
    | {
          kind: "ready";
          transport: "imessage" | "rcs";
          dispatch(owner?: MessagingSendAttemptOwner): Promise<MessagingSendResult>;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

export type MessagingNewChatAdmission =
    | {
          kind: "ready";
          transport: "imessage" | "rcs";
          dispatch(owner?: MessagingSendAttemptOwner): Promise<{ guid: string }>;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

/** Idempotency controls used by a send that acknowledges before its physical dispatch settles. */
export interface MessagingAttachmentSettlementOwner extends MessagingSendAttemptOwner {
    deferSettlement(): {
        confirmSuccess(): void;
        provenNotDispatched(error?: unknown): void;
        retainOutcomeUnknown(error?: unknown): void;
    };
}

export type MessagingAttachmentAdmission =
    | {
          kind: "ready";
          transport: "imessage" | "rcs";
          dispatch(
              input: Omit<SendAttachmentInput, "chatGuid">,
              settlementOwner?: MessagingAttachmentSettlementOwner
          ): Promise<MessagingSendResult>;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

export interface MessagingStagedRcsAttachmentInput {
    name: string;
    mimeType: string;
    subject?: string;
    tempGuid?: string;
    /** Encoded payload bytes reserved before the staged file is read into memory. */
    encodedBytes: number;
    loadDataBase64(): Promise<string>;
    onBackgroundSendError?: (error: unknown, retryable: boolean) => void;
    onBackgroundCompletionError?: (error: unknown) => void;
}

export interface MessagingStagedRcsDispatchAttempt {
    outcome: Promise<MessagingSendResult>;
    /** Always fulfills once the staged loader can no longer touch its source path. */
    preparation: Promise<void>;
}

export type MessagingStagedAttachmentAdmission =
    | {
          kind: "ready";
          transport: "rcs";
          dispatch(
              input: MessagingStagedRcsAttachmentInput,
              settlementOwner?: MessagingAttachmentSettlementOwner
          ): MessagingStagedRcsDispatchAttempt;
      }
    | {
          kind: "ready";
          transport: "imessage";
          dispatch(
              input: Omit<SendAttachmentFileInput, "chatGuid">,
              settlementOwner?: MessagingAttachmentSettlementOwner,
              onOutcomeUnknown?: () => void
          ): Promise<MessagingSendResult>;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

export type MessagingGroupIconUpdateAdmission =
    | {
          kind: "ready";
          transport: "imessage";
          dispatch(filePath: string): Promise<void>;
      }
    | { kind: "unsupported"; action: "set-group-icon" };

export type MessagingIMessageOnlyResult =
    | { kind: "performed"; transport: "imessage" }
    | { kind: "unsupported"; action: IMessageOnlyActionName };

export type MessagingEditResult =
    | { kind: "performed"; transport: "imessage"; result: MessagingSendResult }
    | { kind: "unsupported"; action: "edit-message" };

export interface MessagingGateway {
    admitTextSend(
        input: SendTextInput,
        multipartParts?: () => MultipartPart[]
    ): MessagingTextSendAdmission;
    admitNewChat(input: MessagingNewChatInput): MessagingNewChatAdmission;
    admitAttachmentSend(chatGuid: string): MessagingAttachmentAdmission;
    admitStagedAttachmentSend(chatGuid: string): MessagingStagedAttachmentAdmission;
    admitGroupIconUpdate(chatGuid: string): MessagingGroupIconUpdateAdmission;
    setTyping(chatGuid: string, active: boolean): Promise<MessagingMutationResult>;
    setReadState(chatGuid: string, read: boolean): Promise<MessagingMutationResult>;
    sendReaction(input: MessagingReactionInput): Promise<MessagingReactionResult>;
    editMessage(input: {
        chatGuid: string;
        messageGuid: string;
        editedText: string;
        backwardsCompatText?: string;
        partIndex?: number;
    }): Promise<MessagingEditResult>;
    unsendMessage(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex?: number;
    }): Promise<MessagingIMessageOnlyResult>;
    renameChat(chatGuid: string, displayName: string): Promise<MessagingIMessageOnlyResult>;
    updateParticipant(
        chatGuid: string,
        action: "add" | "remove",
        address: string
    ): Promise<MessagingIMessageOnlyResult>;
    leaveChat(chatGuid: string): Promise<MessagingIMessageOnlyResult>;
    removeGroupIcon(chatGuid: string): Promise<MessagingIMessageOnlyResult>;
    deleteChat(chatGuid: string): Promise<MessagingIMessageOnlyResult>;
    deleteMessage(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex?: number;
    }): Promise<MessagingIMessageOnlyResult>;
}

type RcsAdmission =
    | { kind: "ready"; transport: RcsMutationTransport }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

interface PreparedRcsMediaDispatchInput {
    name: string;
    mimeType: string;
    encodedBytes: number;
    loadDataBase64(): Promise<string>;
    subject?: string;
    tempGuid?: string;
    onBackgroundSendError?: (error: unknown, retryable: boolean) => void;
    onBackgroundCompletionError?: (error: unknown) => void;
}

interface PreparedRcsMediaDispatchAttempt {
    outcome: Promise<MessagingSendResult>;
    preparation: Promise<void>;
}

/**
 * Centralize transport selection for the first common messaging capabilities. API-specific
 * exceptions and response shapes remain at the operation boundary.
 */
export function createMessagingGateway(deps: MessagingGatewayDependencies): MessagingGateway {
    const admitRcs = (): RcsAdmission => {
        if (!deps.rcsEnabled()) {
            return { kind: "unavailable", reason: "rcs-disabled-or-unwired" };
        }
        const transport = deps.rcsTransport();
        if (!transport) {
            return { kind: "unavailable", reason: "rcs-disabled-or-unwired" };
        }
        if (!deps.rcsReady()) {
            return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
        }
        return { kind: "ready", transport };
    };
    const unsupportedIMessageOnly = <Action extends IMessageOnlyActionName>(
        chatGuid: string,
        action: Action,
        messageGuid?: string
    ): { kind: "unsupported"; action: Action } | null => {
        if (isRcsChatGuid(chatGuid) || (messageGuid !== undefined && isRcsMessageTargetGuid(messageGuid))) {
            return { kind: "unsupported", action };
        }
        return null;
    };
    const dispatchPreparedRcsMedia = (
        transport: RcsMutationTransport,
        chatGuid: string,
        input: PreparedRcsMediaDispatchInput,
        settlementOwner: MessagingAttachmentSettlementOwner | undefined
    ): PreparedRcsMediaDispatchAttempt => {
        const conversationId = rcsConversationIdFromGuid(chatGuid);
        const correlation = createRcsAttemptCorrelation(
            input.tempGuid,
            settlementOwner?.attemptGuid
        );
        const detached =
            input.tempGuid && deps.onRcsSendError && settlementOwner
                ? {
                      tempGuid: input.tempGuid,
                      attemptGuid: correlation.attemptGuid,
                      onSendError: deps.onRcsSendError,
                      settlementOwner
                  }
                : null;
        let deferred: ReturnType<MessagingAttachmentSettlementOwner["deferSettlement"]> | undefined;
        let releaseDispatch: (() => void) | undefined;
        const reportCompletionError = (error: unknown): void => {
            try {
                input.onBackgroundCompletionError?.(error);
            } catch {
                // Detached application diagnostics are always contained.
            }
        };
        const releaseAfterPhysicalCompletion = (): void => {
            const release = releaseDispatch;
            releaseDispatch = undefined;
            if (!release) return;
            try {
                release();
            } catch (error) {
                reportCompletionError(error);
            }
        };

        const attempt = transport.sendPreparedMedia({
            conversationID: conversationId,
            text: input.subject ?? "",
            fileName: input.name,
            mimeType: input.mimeType,
            tmpID: correlation.wireTmpId,
            prepareDataBase64: async assertCurrent => {
                const dispatchGate = deps.mediaDispatchGate;
                if (!dispatchGate) throw new Error("RCS media dispatch capacity is unavailable");
                releaseDispatch = dispatchGate.acquire(input.encodedBytes);
                assertCurrent();
                return input.loadDataBase64();
            },
            beforeDispatch: detached
                ? () => {
                      deferred = detached.settlementOwner.deferSettlement();
                  }
                : undefined
        });
        // The logical outcome may be force-settled during shutdown. Capacity follows the raw
        // preparation/fetch/body Promise instead and therefore cannot be released prematurely.
        void attempt.physical.then(releaseAfterPhysicalCompletion, releaseAfterPhysicalCompletion);
        let preparationCompleted = false;
        void attempt.preparation.then(
            () => {
                preparationCompleted = true;
            },
            () => undefined
        );
        const preparation = attempt.preparation.then(
            () => undefined,
            () => undefined
        );
        const outcome = (async (): Promise<MessagingSendResult> => {
            if (detached) {
                // Successful acknowledgement waits for detached bytes + deferSettlement + send
                // construction. A force-settled lifecycle failure may still win while loading; that
                // path never acknowledges and the generation-bound work cannot migrate after restart.
                await Promise.race([attempt.preparation, attempt.outcome.then(() => undefined)]);
                if (!deferred) throw new Error("RCS media settlement owner was not established");
                const ownedDeferred = deferred;
                void attempt.outcome
                    .then(
                        () => ownedDeferred.confirmSuccess(),
                        (error: unknown) => {
                            const retryable = isRetryableRcsSendError(error);
                            try {
                                input.onBackgroundSendError?.(error, retryable);
                            } catch {
                                // Diagnostics cannot control settlement, reporting, or capacity.
                            }
                            let completionFailed = false;
                            let completionError: unknown;
                            try {
                                if (retryable) ownedDeferred.provenNotDispatched(error);
                                else ownedDeferred.retainOutcomeUnknown(error);
                            } catch (settlementError) {
                                completionFailed = true;
                                completionError = settlementError;
                            }
                            try {
                                detached.onSendError(
                                    detached.tempGuid,
                                    chatGuid,
                                    rcsSendErrorCode(error),
                                    retryable,
                                    detached.attemptGuid
                                );
                            } catch (reportingError) {
                                if (!completionFailed) completionError = reportingError;
                                completionFailed = true;
                            }
                            if (completionFailed) throw completionError;
                        }
                    )
                    .catch(reportCompletionError);
                return { guid: detached.tempGuid, viaPrivateApi: false };
            }

            try {
                await attempt.outcome;
                return { guid: correlation.tempGuid, viaPrivateApi: false };
            } catch (error) {
                if (preparationCompleted && !isRetryableRcsSendError(error)) {
                    settlementOwner?.retainRejection();
                }
                throw error;
            }
        })();
        return { outcome, preparation };
    };

    return {
        admitTextSend(input, multipartParts) {
            if (isRcsChatGuid(input.chatGuid)) {
                const admission = admitRcs();
                if (admission.kind !== "ready") return admission;
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(owner) {
                        const correlation = createRcsAttemptCorrelation(
                            input.tempGuid,
                            owner?.attemptGuid
                        );
                        try {
                            await admission.transport.sendText(
                                rcsConversationIdFromGuid(input.chatGuid),
                                input.text ?? "",
                                correlation.wireTmpId
                            );
                            return { guid: correlation.tempGuid, viaPrivateApi: false };
                        } catch (error) {
                            if (!isRetryableRcsSendError(error)) owner?.retainRejection();
                            throw error;
                        }
                    }
                };
            }

            return {
                kind: "ready",
                transport: "imessage",
                async dispatch(owner) {
                    try {
                        if (multipartParts) {
                            return await deps.imessageTransport().sendMultipart({
                                chatGuid: input.chatGuid,
                                parts: multipartParts(),
                                tempGuid: input.tempGuid,
                                selectedMessageGuid: input.selectedMessageGuid,
                                partIndex: input.partIndex,
                                effectId: input.effectId
                            });
                        }
                        return await deps.imessageTransport().sendText(input);
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) owner?.retainRejection();
                        throw error;
                    }
                }
            };
        },

        admitNewChat(input) {
            if ((input.service ?? "").toUpperCase() === "RCS") {
                const admission = admitRcs();
                if (admission.kind !== "ready") return admission;
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(owner) {
                        const address = input.addresses[0];
                        if (!address) {
                            throw new Error("new-chat: an address is required to start an RCS conversation");
                        }
                        let initialSendAttempted = false;
                        try {
                            const conversation = await admission.transport.getOrCreateConversation(address);
                            deps.cacheRcsConversation?.(conversation);
                            const result = { guid: rcsChatGuid(conversation.conversationID) };
                            if (input.message) {
                                const correlation = createRcsAttemptCorrelation(
                                    input.tempGuid,
                                    owner?.attemptGuid
                                );
                                initialSendAttempted = true;
                                await admission.transport.sendText(
                                    conversation.conversationID,
                                    input.message,
                                    correlation.wireTmpId
                                );
                            }
                            return result;
                        } catch (error) {
                            if (initialSendAttempted && !isRetryableRcsSendError(error)) {
                                owner?.retainRejection();
                            }
                            throw error;
                        }
                    }
                };
            }

            return {
                kind: "ready",
                transport: "imessage",
                async dispatch(owner) {
                    try {
                        const { guid } = await deps.imessageTransport().createChat({
                            addresses: input.addresses,
                            service: input.service,
                            message: input.message,
                            tempGuid: input.tempGuid
                        });
                        return { guid };
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) owner?.retainRejection();
                        throw error;
                    }
                }
            };
        },

        admitAttachmentSend(chatGuid) {
            if (isRcsChatGuid(chatGuid)) {
                const admission = admitRcs();
                if (admission.kind !== "ready") return admission;
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(input, settlementOwner) {
                        const mimeType = mimeFromName(input.name);
                        return dispatchPreparedRcsMedia(
                            admission.transport,
                            chatGuid,
                            {
                                name: input.name,
                                mimeType,
                                encodedBytes: Buffer.byteLength(input.dataBase64, "utf8"),
                                loadDataBase64: async () => input.dataBase64,
                                subject: input.subject,
                                tempGuid: input.tempGuid
                            },
                            settlementOwner
                        ).outcome;
                    }
                };
            }

            return {
                kind: "ready",
                transport: "imessage",
                async dispatch(input, settlementOwner) {
                    try {
                        return await deps.imessageTransport().sendAttachment({ ...input, chatGuid });
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) settlementOwner?.retainRejection();
                        throw error;
                    }
                }
            };
        },

        admitStagedAttachmentSend(chatGuid) {
            if (isRcsChatGuid(chatGuid)) {
                const admission = admitRcs();
                if (admission.kind !== "ready") return admission;
                return {
                    kind: "ready",
                    transport: "rcs",
                    dispatch(input, settlementOwner) {
                        return dispatchPreparedRcsMedia(
                            admission.transport,
                            chatGuid,
                            {
                                name: input.name,
                                mimeType: input.mimeType,
                                encodedBytes: input.encodedBytes,
                                loadDataBase64: () => input.loadDataBase64(),
                                subject: input.subject,
                                tempGuid: input.tempGuid,
                                onBackgroundSendError: input.onBackgroundSendError,
                                onBackgroundCompletionError: input.onBackgroundCompletionError
                            },
                            settlementOwner
                        );
                    }
                };
            }

            return {
                kind: "ready",
                transport: "imessage",
                async dispatch(input, settlementOwner, onOutcomeUnknown) {
                    try {
                        return await deps.imessageTransport().sendAttachmentFile({ ...input, chatGuid });
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) {
                            onOutcomeUnknown?.();
                            settlementOwner?.retainRejection();
                        }
                        throw error;
                    }
                }
            };
        },

        admitGroupIconUpdate(chatGuid) {
            if (isRcsChatGuid(chatGuid)) {
                return { kind: "unsupported", action: "set-group-icon" };
            }
            return {
                kind: "ready",
                transport: "imessage",
                async dispatch(filePath) {
                    await deps.imessageTransport().setGroupPhoto(chatGuid, filePath);
                }
            };
        },

        async setTyping(chatGuid, active) {
            if (!isRcsChatGuid(chatGuid)) {
                await deps.imessageTransport().setTyping(chatGuid, active);
                return { kind: "performed", transport: "imessage" };
            }

            // The sidecar has only a start-typing capability. Unsupported is permanent and takes
            // precedence over temporary bridge availability for this already-classified target.
            if (!active) return { kind: "unsupported", action: "stop-typing" };
            const admission = admitRcs();
            if (admission.kind !== "ready") return admission;
            await admission.transport.setTyping(rcsConversationIdFromGuid(chatGuid), true);
            return { kind: "performed", transport: "rcs" };
        },

        async setReadState(chatGuid, read) {
            if (!isRcsChatGuid(chatGuid)) {
                const transport = deps.imessageTransport();
                if (read) await transport.markRead(chatGuid);
                else await transport.markUnread(chatGuid);
                return { kind: "performed", transport: "imessage" };
            }

            // The sidecar cannot mark unread. Keep that capability result independent of whether
            // the child happens to be enabled or running at this instant.
            if (!read) return { kind: "unsupported", action: "mark-chat-unread" };
            const admission = admitRcs();
            if (admission.kind !== "ready") return admission;
            await admission.transport.markRead(rcsConversationIdFromGuid(chatGuid));
            return { kind: "performed", transport: "rcs" };
        },

        async sendReaction(input) {
            if (!isRcsChatGuid(input.chatGuid)) {
                const result = await deps.imessageTransport().sendReaction({
                    chatGuid: input.chatGuid,
                    messageGuid: input.messageGuid,
                    reactionType: input.reactionType,
                    emoji: input.reactionEmoji,
                    partIndex: input.partIndex
                });
                return { kind: "performed", transport: "imessage", result };
            }

            // Reaction support is evaluated only after live RCS admission, preserving the public
            // precedence of disabled/restarting bridge errors over an unsupported tapback.
            const admission = admitRcs();
            if (admission.kind !== "ready") return admission;
            const resolved = resolveOutboundReaction(input.reactionType, input.reactionEmoji);
            if (!resolved) return { kind: "unsupported", action: "send-reaction" };
            const messageId = isRcsMessageTargetGuid(input.messageGuid)
                ? input.messageGuid.slice(RCS_MESSAGE_GUID_PREFIX.length)
                : input.messageGuid;
            await admission.transport.sendReaction(
                rcsConversationIdFromGuid(input.chatGuid),
                messageId,
                resolved.emoji,
                resolved.action
            );
            return {
                kind: "performed",
                transport: "rcs",
                result: { guid: input.messageGuid, viaPrivateApi: false }
            };
        },

        async editMessage(input) {
            const unsupported = unsupportedIMessageOnly(
                input.chatGuid,
                "edit-message",
                input.messageGuid
            );
            if (unsupported) return unsupported;
            const result = await deps.imessageTransport().editMessage(input);
            return { kind: "performed", transport: "imessage", result };
        },

        async unsendMessage(input) {
            const unsupported = unsupportedIMessageOnly(
                input.chatGuid,
                "unsend-message",
                input.messageGuid
            );
            if (unsupported) return unsupported;
            await deps.imessageTransport().unsendMessage(input);
            return { kind: "performed", transport: "imessage" };
        },

        async renameChat(chatGuid, displayName) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "rename-chat");
            if (unsupported) return unsupported;
            await deps.imessageTransport().renameChat(chatGuid, displayName);
            return { kind: "performed", transport: "imessage" };
        },

        async updateParticipant(chatGuid, action, address) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "update-participant");
            if (unsupported) return unsupported;
            const transport = deps.imessageTransport();
            if (action === "add") await transport.addParticipant(chatGuid, address);
            else await transport.removeParticipant(chatGuid, address);
            return { kind: "performed", transport: "imessage" };
        },

        async leaveChat(chatGuid) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "leave-chat");
            if (unsupported) return unsupported;
            await deps.imessageTransport().leaveChat(chatGuid);
            return { kind: "performed", transport: "imessage" };
        },

        async removeGroupIcon(chatGuid) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "remove-group-icon");
            if (unsupported) return unsupported;
            await deps.imessageTransport().setGroupPhoto(chatGuid);
            return { kind: "performed", transport: "imessage" };
        },

        async deleteChat(chatGuid) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "delete-chat");
            if (unsupported) return unsupported;
            await deps.imessageTransport().deleteChat(chatGuid);
            return { kind: "performed", transport: "imessage" };
        },

        async deleteMessage(input) {
            const unsupported = unsupportedIMessageOnly(
                input.chatGuid,
                "delete-message",
                input.messageGuid
            );
            if (unsupported) return unsupported;
            await deps.imessageTransport().deleteMessage(input);
            return { kind: "performed", transport: "imessage" };
        }
    };
}
