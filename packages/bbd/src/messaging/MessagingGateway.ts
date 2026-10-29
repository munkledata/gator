import {
    messageDispatchMayHaveOccurred,
    type SendAttachmentFileInput,
    type MultipartPart,
    type SendAttachmentInput,
    type SendMultipartInput,
    type SendTextInput
} from "./MessageSender";
import { isRcsChatGuid, rcsChatGuid, rcsConversationIdFromGuid } from "../rcs/rcsMapping";
import { isRcsMessageTargetGuid, isRcsProviderEpoch, parseRcsMessageGuid } from "../rcs/rcsProviderIdentity";
import { resolveOutboundReaction } from "../rcs/rcsReactions";
import {
    isRetryableRcsSendError,
    isRcsMediaPreparationTimeout,
    rcsSendErrorCode,
    type RcsDispatchAdmission,
    type RcsPreparedMediaSendAttempt,
    type RcsPreparedMediaSendInput
} from "../rcs/RcsSender";
import type { RcsSidecarConversation } from "../rcs/rcsTypes";
import {
    createRcsAttemptCorrelation,
    isRcsShortTmpId,
    RCS_SEND_ATTEMPT_REPLAY_TTL_MS,
    type RcsSendContent
} from "../rcs/rcsAttemptCorrelation";
import type { RcsMediaDispatchReservation } from "../rcs/rcsMediaDispatchGate";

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
    /** Exact Google pairing epoch captured by the client before requesting an RCS conversation. */
    providerEpoch?: string;
    tempGuid?: string;
    clientAttemptGeneration?: number;
}

export interface MessagingSendResult {
    guid?: string;
    viaPrivateApi: boolean;
    /** Public physical-attempt identity; never the sidecar's opaque wire tmpID. */
    attemptGuid?: string;
    /** App-owned retry generation round-tripped only for a v2 RCS attempt. */
    clientAttemptGeneration?: number;
}

export interface MessagingNewChatResult {
    guid: string;
    /** Logical client message identity for the admitted RCS initial message. */
    tempGuid?: string;
    /** Present only when an RCS initial message was admitted. */
    attemptGuid?: string;
    /** App-owned retry generation round-tripped only for a v2 RCS attempt. */
    clientAttemptGeneration?: number;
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
    unsendMessage(input: { chatGuid: string; messageGuid: string; partIndex?: number }): Promise<void>;
    deleteChat(chatGuid: string): Promise<void>;
    deleteMessage(input: { chatGuid: string; messageGuid: string; partIndex?: number }): Promise<void>;
}

export interface RcsMutationTransport {
    captureAdmission(): RcsDispatchAdmission | undefined;
    sendText(
        conversationId: string,
        text: string,
        tempGuid: string | undefined,
        providerEpoch: string
    ): Promise<{ tmpID: string }>;
    sendMedia(
        conversationId: string,
        text: string,
        fileName: string,
        mimeType: string,
        dataBase64: string,
        tempGuid: string | undefined,
        providerEpoch: string
    ): Promise<{ tmpID: string }>;
    sendPreparedMedia(input: RcsPreparedMediaSendInput): RcsPreparedMediaSendAttempt;
    getOrCreateConversation(address: string, providerEpoch: string): Promise<RcsSidecarConversation>;
    setTyping(conversationId: string, active: boolean, providerEpoch: string): Promise<void>;
    markRead(conversationId: string, messageId: string | undefined, providerEpoch: string): Promise<void>;
    sendReaction(
        conversationId: string,
        messageId: string,
        emoji: string,
        action: "add" | "remove",
        providerEpoch: string
    ): Promise<unknown>;
}

export interface MessagingGatewayDependencies {
    imessageTransport: () => IMessageMutationTransport;
    rcsTransport: () => RcsMutationTransport | undefined;
    /** Live product gate. */
    rcsEnabled: () => boolean;
    /** Live child-process readiness gate. */
    rcsReady: () => boolean;
    /** Exact pairing epoch admitted by the process-local identity gate. */
    rcsProviderEpoch: () => string | undefined;
    /** Publish a newly resolved RCS conversation to the shared read cache. */
    cacheRcsConversation?: (conversation: RcsSidecarConversation) => void;
    /** Shared capacity for every in-memory RCS media relay. */
    mediaDispatchGate?: { acquire(encodedBytes: number): () => void };
    /**
     * Mint a short Google-shaped tmpID for one RCS send and keep the attempt envelope it stands for,
     * with a record of what the send carries for linking Google's copy of the message, which never
     * carries our tmpID (RcsCacheStore.mintOutboundTmpId). Undefined, or any failure, sends the
     * envelope itself and records nothing.
     */
    mintRcsShortTmpId?: (input: {
        providerEpoch: string;
        conversationId: string;
        correlation: string;
        content: RcsSendContent;
    }) => string | undefined;
    /** Open a file send's record when the file is handed to gator-rcs (a text's opens when minted). */
    openRcsSendRecord?: (tmpId: string) => void;
    /**
     * Close a send's record when its send call fails in any way, so no later copy links to it. True
     * when Google's copy had already taken the record, which then stays linked.
     */
    closeRcsSendRecord?: (tmpId: string) => boolean;
    /**
     * Record an RCS reaction about to be handed to gator-rcs, so the snapshot that shows it can teach
     * bbd our own participant id (RcsCacheStore.noteSentReaction). Failures are ignored.
     */
    noteRcsSentReaction?: (input: {
        providerEpoch: string;
        conversationId: string;
        messageId: string;
        emoji: string;
        action: "add" | "remove";
    }) => void;
    /** Report a detached RCS media failure using the caller's temporary message identity. */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
}

export type UnsupportedRcsActionName =
    | "stop-typing"
    | "mark-chat-unread"
    | "edit-message"
    | "unsend-message"
    | "leave-chat"
    | "remove-group-icon"
    | "delete-chat"
    | "delete-message";

type IMessageOnlyActionName = Exclude<
    UnsupportedRcsActionName,
    "stop-typing" | "mark-chat-unread" | "remove-group-icon"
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
    retainSuccessFor(ttlMs: number): void;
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
          dispatch(owner?: MessagingSendAttemptOwner): Promise<MessagingNewChatResult>;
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
    /** Message text carried beside the one media part by the RCS sidecar. */
    text?: string;
    tempGuid?: string;
    clientAttemptGeneration?: number;
    /** Encoded payload bytes reserved before the staged file is read into memory. */
    encodedBytes: number;
    /**
     * Media capacity the caller already waited for. Preparation takes it over instead of acquiring
     * its own; the caller gives it back if preparation never starts.
     */
    dispatchReservation?: RcsMediaDispatchReservation;
    loadDataBase64(signal?: AbortSignal): Promise<string>;
    onBackgroundSendError?: (error: unknown, retryable: boolean) => void;
    onBackgroundCompletionError?: (error: unknown) => void;
}

export interface MessagingStagedRcsDispatchAttempt {
    outcome: Promise<MessagingSendResult>;
    /** Always fulfills once the staged loader can no longer touch its source path. */
    preparation: Promise<void>;
    /** Lets the HTTP owner hand off cleanup when logical authority settles before raw preparation. */
    preparationDisposition: Promise<"ordinary" | "media_preparation_timeout" | "detached_preparation">;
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
              input: Omit<SendAttachmentFileInput, "chatGuid"> & { message?: string },
              settlementOwner?: MessagingAttachmentSettlementOwner,
              onOutcomeUnknown?: () => void
          ): Promise<MessagingSendResult>;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

export type MessagingIMessageOnlyResult =
    { kind: "performed"; transport: "imessage" } | { kind: "unsupported"; action: IMessageOnlyActionName };

export type MessagingEditResult =
    | { kind: "performed"; transport: "imessage"; result: MessagingSendResult }
    | { kind: "unsupported"; action: "edit-message" };

export interface MessagingGateway {
    admitTextSend(input: SendTextInput, multipartParts?: () => MultipartPart[]): MessagingTextSendAdmission;
    admitNewChat(input: MessagingNewChatInput): MessagingNewChatAdmission;
    admitAttachmentSend(chatGuid: string): MessagingAttachmentAdmission;
    admitStagedAttachmentSend(chatGuid: string): MessagingStagedAttachmentAdmission;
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
    deleteChat(chatGuid: string): Promise<MessagingIMessageOnlyResult>;
    deleteMessage(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex?: number;
    }): Promise<MessagingIMessageOnlyResult>;
}

type RcsAdmission =
    | {
          kind: "ready";
          transport: RcsMutationTransport;
          dispatchAdmission: RcsDispatchAdmission;
          providerEpoch: string;
      }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

interface PreparedRcsMediaDispatchInput {
    name: string;
    mimeType: string;
    encodedBytes: number;
    dispatchReservation?: RcsMediaDispatchReservation;
    loadDataBase64(signal?: AbortSignal): Promise<string>;
    text?: string;
    tempGuid?: string;
    clientAttemptGeneration?: number;
    onBackgroundSendError?: (error: unknown, retryable: boolean) => void;
    onBackgroundCompletionError?: (error: unknown) => void;
}

interface PreparedRcsMediaDispatchAttempt {
    outcome: Promise<MessagingSendResult>;
    preparation: Promise<void>;
    preparationDisposition: Promise<"ordinary" | "media_preparation_timeout" | "detached_preparation">;
}

/**
 * Centralize transport selection for the first common messaging capabilities. API-specific
 * exceptions and response shapes remain at the operation boundary.
 */
export function createMessagingGateway(deps: MessagingGatewayDependencies): MessagingGateway {
    /**
     * The short Google-shaped tmpID the RCS cache keeps for this attempt, with its record of what the
     * send carries, or undefined when none can be minted: the send then carries its attempt envelope
     * as the tmpID and is not recorded for linking.
     */
    const mintShortTmpId = (
        envelope: string,
        providerEpoch: string,
        conversationId: string,
        content: RcsSendContent
    ): string | undefined => {
        try {
            const minted = deps.mintRcsShortTmpId?.({ providerEpoch, conversationId, correlation: envelope, content });
            // An empty tmpID would let the sidecar choose its own, and the attempt would be lost.
            return isRcsShortTmpId(minted) ? minted : undefined;
        } catch {
            return undefined;
        }
    };
    // Recording never fails a send: the cache counts its own failures (RcsCacheStore.unrecordedSends).
    const openSendRecord = (tmpId: string | undefined): void => {
        if (tmpId === undefined) return;
        try {
            deps.openRcsSendRecord?.(tmpId);
        } catch {
            // See above.
        }
    };
    /** Whether Google's copy had already taken the record; false when it had not, or on a failure. */
    const closeSendRecord = (tmpId: string | undefined): boolean => {
        if (tmpId === undefined) return false;
        try {
            return deps.closeRcsSendRecord?.(tmpId) === true;
        } catch {
            // See above.
            return false;
        }
    };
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
        const providerEpoch = deps.rcsProviderEpoch();
        if (!isRcsProviderEpoch(providerEpoch)) {
            return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
        }
        const dispatchAdmission = transport.captureAdmission();
        if (!dispatchAdmission) {
            return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
        }
        if (deps.rcsProviderEpoch() !== providerEpoch) {
            return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
        }
        return { kind: "ready", transport, dispatchAdmission, providerEpoch };
    };
    const assertRcsDispatchReady = (admission: Extract<RcsAdmission, { kind: "ready" }>): void => {
        admission.dispatchAdmission.assertReady(
            deps.rcsEnabled() && deps.rcsReady() && deps.rcsProviderEpoch() === admission.providerEpoch
        );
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
        admission: Extract<RcsAdmission, { kind: "ready" }>,
        chatGuid: string,
        input: PreparedRcsMediaDispatchInput,
        settlementOwner: MessagingAttachmentSettlementOwner | undefined
    ): PreparedRcsMediaDispatchAttempt => {
        settlementOwner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
        const conversationId = rcsConversationIdFromGuid(chatGuid, admission.providerEpoch);
        if (!conversationId) throw new Error("RCS chat belongs to an inactive provider epoch");
        const correlation = createRcsAttemptCorrelation(
            input.tempGuid,
            settlementOwner?.attemptGuid,
            input.clientAttemptGeneration
        );
        const detached =
            input.tempGuid && deps.onRcsSendError && settlementOwner
                ? {
                      tempGuid: input.tempGuid,
                      attemptGuid: correlation.attemptGuid,
                      clientAttemptGeneration: correlation.clientAttemptGeneration,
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

        const text = input.text ?? "";
        assertRcsDispatchReady(admission);
        // Minted before the file is read, so its record opens only at the hand-off (beforeDispatch).
        const shortTmpId = mintShortTmpId(correlation.wireTmpId, admission.providerEpoch, conversationId, {
            text,
            mimeType: input.mimeType
        });
        const attempt = admission.transport.sendPreparedMedia({
            conversationID: conversationId,
            text,
            fileName: input.name,
            mimeType: input.mimeType,
            tmpID: shortTmpId ?? correlation.wireTmpId,
            providerEpoch: admission.providerEpoch,
            prepareDataBase64: async (assertCurrent, signal) => {
                if (input.dispatchReservation) {
                    releaseDispatch = input.dispatchReservation.take();
                } else {
                    const dispatchGate = deps.mediaDispatchGate;
                    if (!dispatchGate) throw new Error("RCS media dispatch capacity is unavailable");
                    releaseDispatch = dispatchGate.acquire(input.encodedBytes);
                }
                assertCurrent();
                return input.loadDataBase64(signal);
            },
            beforeDispatch: () => {
                assertRcsDispatchReady(admission);
                if (detached) {
                    deferred = detached.settlementOwner.deferSettlement();
                }
                // The last check before the hand-off passed. A file refused as busy, or whose
                // preparation failed, never gets here, so its record never opens.
                openSendRecord(shortTmpId);
            }
        });
        // Any failure of the send closes its record, an unknown outcome included: the app shows that
        // send as failed, so a late copy of it must stay a message of its own. Registered before the
        // background report below, so by Promise FIFO ordering the record is closed before it runs.
        let copyTookRecord = false;
        void attempt.outcome.catch(() => {
            copyTookRecord = closeSendRecord(shortTmpId);
        });
        // The logical outcome may be force-settled during shutdown. Capacity follows the raw
        // preparation/fetch/body Promise instead and therefore cannot be released prematurely.
        void attempt.physical.then(releaseAfterPhysicalCompletion, releaseAfterPhysicalCompletion);
        let preparationCompleted = false;
        let preparationSettled = false;
        // Register this observer before the mapped outcome below. When ordinary preparation rejects,
        // Promise FIFO ordering marks the raw barrier settled before its logical rejection is mapped.
        const preparation = attempt.preparation.then(
            () => {
                preparationCompleted = true;
                preparationSettled = true;
            },
            () => {
                preparationSettled = true;
            }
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
                            // Google's copy of this file already took its record, so the file reached
                            // Google and the app already shows it as sent: reporting an unknown outcome
                            // would mark that message failed for good. A failure Google reports later
                            // still reaches the app as a failed frame. A refusal proves the file never
                            // left, so a copy that took its record was another message: the app is told.
                            if (retryable || !copyTookRecord) {
                                try {
                                    detached.onSendError(
                                        detached.tempGuid,
                                        chatGuid,
                                        rcsSendErrorCode(error),
                                        retryable,
                                        detached.attemptGuid,
                                        detached.clientAttemptGeneration
                                    );
                                } catch (reportingError) {
                                    if (!completionFailed) completionError = reportingError;
                                    completionFailed = true;
                                }
                            }
                            if (completionFailed) throw completionError;
                        }
                    )
                    .catch(reportCompletionError);
                return {
                    guid: detached.tempGuid,
                    viaPrivateApi: false,
                    attemptGuid: correlation.attemptGuid,
                    ...(correlation.clientAttemptGeneration !== undefined
                        ? { clientAttemptGeneration: correlation.clientAttemptGeneration }
                        : {})
                };
            }

            try {
                await attempt.outcome;
                return {
                    guid: correlation.tempGuid,
                    viaPrivateApi: false,
                    attemptGuid: correlation.attemptGuid,
                    ...(correlation.clientAttemptGeneration !== undefined
                        ? { clientAttemptGeneration: correlation.clientAttemptGeneration }
                        : {})
                };
            } catch (error) {
                if (preparationCompleted && !isRetryableRcsSendError(error)) {
                    settlementOwner?.retainRejection();
                }
                throw error;
            }
        })();
        const preparationDisposition = outcome.then(
            () => (preparationSettled ? ("ordinary" as const) : ("detached_preparation" as const)),
            (error: unknown) => {
                if (isRcsMediaPreparationTimeout(error)) return "media_preparation_timeout" as const;
                return preparationSettled ? ("ordinary" as const) : ("detached_preparation" as const);
            }
        );
        return { outcome, preparation, preparationDisposition };
    };

    return {
        admitTextSend(input, multipartParts) {
            if (isRcsChatGuid(input.chatGuid)) {
                const admission = admitRcs();
                if (admission.kind !== "ready") return admission;
                const conversationId = rcsConversationIdFromGuid(input.chatGuid, admission.providerEpoch);
                if (!conversationId) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(owner) {
                        owner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
                        const correlation = createRcsAttemptCorrelation(
                            input.tempGuid,
                            owner?.attemptGuid,
                            input.clientAttemptGeneration
                        );
                        const text = input.text ?? "";
                        let shortTmpId: string | undefined;
                        try {
                            assertRcsDispatchReady(admission);
                            // Minted, and its record opened, immediately before the hand-off.
                            shortTmpId = mintShortTmpId(
                                correlation.wireTmpId,
                                admission.providerEpoch,
                                conversationId,
                                { text }
                            );
                            await admission.transport.sendText(
                                conversationId,
                                text,
                                shortTmpId ?? correlation.wireTmpId,
                                admission.providerEpoch
                            );
                            return {
                                guid: correlation.tempGuid,
                                viaPrivateApi: false,
                                attemptGuid: correlation.attemptGuid,
                                ...(correlation.clientAttemptGeneration !== undefined
                                    ? { clientAttemptGeneration: correlation.clientAttemptGeneration }
                                    : {})
                            };
                        } catch (error) {
                            closeSendRecord(shortTmpId);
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
                if (input.providerEpoch !== admission.providerEpoch) {
                    return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
                }
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(owner) {
                        if (input.addresses.length !== 1 || !input.addresses[0]) {
                            throw new Error("new-chat: RCS chat creation requires exactly one address");
                        }
                        owner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
                        const address = input.addresses[0];
                        let initialSendAttempted = false;
                        let shortTmpId: string | undefined;
                        try {
                            assertRcsDispatchReady(admission);
                            const conversation = await admission.transport.getOrCreateConversation(
                                address,
                                admission.providerEpoch
                            );
                            assertRcsDispatchReady(admission);
                            if (conversation.providerEpoch !== admission.providerEpoch) {
                                throw new Error("RCS conversation belongs to an inactive provider epoch");
                            }
                            deps.cacheRcsConversation?.(conversation);
                            let tempGuid: string | undefined;
                            let attemptGuid: string | undefined;
                            let clientAttemptGeneration: number | undefined;
                            if (input.message) {
                                const correlation = createRcsAttemptCorrelation(
                                    input.tempGuid,
                                    owner?.attemptGuid,
                                    input.clientAttemptGeneration
                                );
                                tempGuid = correlation.tempGuid;
                                attemptGuid = correlation.attemptGuid;
                                clientAttemptGeneration = correlation.clientAttemptGeneration;
                                initialSendAttempted = true;
                                assertRcsDispatchReady(admission);
                                // Minted, and its record opened, immediately before the hand-off.
                                shortTmpId = mintShortTmpId(
                                    correlation.wireTmpId,
                                    admission.providerEpoch,
                                    conversation.conversationID,
                                    { text: input.message }
                                );
                                await admission.transport.sendText(
                                    conversation.conversationID,
                                    input.message,
                                    shortTmpId ?? correlation.wireTmpId,
                                    admission.providerEpoch
                                );
                            }
                            return {
                                guid: rcsChatGuid(conversation.conversationID, admission.providerEpoch),
                                ...(tempGuid ? { tempGuid } : {}),
                                ...(attemptGuid ? { attemptGuid } : {}),
                                ...(clientAttemptGeneration !== undefined ? { clientAttemptGeneration } : {})
                            };
                        } catch (error) {
                            closeSendRecord(shortTmpId);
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
                        // A helper acknowledgement proves the chat creation command was accepted,
                        // not delivery of its initial message. Retain replay protection for the
                        // same bounded 90-day horizon used by physical RCS send attempts.
                        owner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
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
                if (!rcsConversationIdFromGuid(chatGuid, admission.providerEpoch)) {
                    return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
                }
                return {
                    kind: "ready",
                    transport: "rcs",
                    async dispatch(input, settlementOwner) {
                        const mimeType = mimeFromName(input.name);
                        return dispatchPreparedRcsMedia(
                            admission,
                            chatGuid,
                            {
                                name: input.name,
                                mimeType,
                                encodedBytes: Buffer.byteLength(input.dataBase64, "utf8"),
                                loadDataBase64: async () => input.dataBase64,
                                // The legacy JSON route named its RCS media caption `subject`.
                                // Preserve that wire input while keeping the gateway semantic exact.
                                text: input.subject,
                                tempGuid: input.tempGuid,
                                clientAttemptGeneration: input.clientAttemptGeneration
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
                if (!rcsConversationIdFromGuid(chatGuid, admission.providerEpoch)) {
                    return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
                }
                return {
                    kind: "ready",
                    transport: "rcs",
                    dispatch(input, settlementOwner) {
                        return dispatchPreparedRcsMedia(
                            admission,
                            chatGuid,
                            {
                                name: input.name,
                                mimeType: input.mimeType,
                                encodedBytes: input.encodedBytes,
                                dispatchReservation: input.dispatchReservation,
                                loadDataBase64: signal => input.loadDataBase64(signal),
                                text: input.text,
                                tempGuid: input.tempGuid,
                                clientAttemptGeneration: input.clientAttemptGeneration,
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
            const conversationId = rcsConversationIdFromGuid(chatGuid, admission.providerEpoch);
            if (!conversationId) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            assertRcsDispatchReady(admission);
            await admission.transport.setTyping(conversationId, true, admission.providerEpoch);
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
            const conversationId = rcsConversationIdFromGuid(chatGuid, admission.providerEpoch);
            if (!conversationId) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            assertRcsDispatchReady(admission);
            await admission.transport.markRead(conversationId, undefined, admission.providerEpoch);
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
            const conversationId = rcsConversationIdFromGuid(input.chatGuid, admission.providerEpoch);
            const messageIdentity = parseRcsMessageGuid(input.messageGuid);
            if (!conversationId || !messageIdentity || messageIdentity.providerEpoch !== admission.providerEpoch) {
                return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            }
            const resolved = resolveOutboundReaction(input.reactionType, input.reactionEmoji);
            if (!resolved) return { kind: "unsupported", action: "send-reaction" };
            assertRcsDispatchReady(admission);
            try {
                deps.noteRcsSentReaction?.({
                    providerEpoch: admission.providerEpoch,
                    conversationId,
                    messageId: messageIdentity.sourceId,
                    emoji: resolved.emoji,
                    action: resolved.action
                });
            } catch {
                // Only the own-reactor lesson is lost; the reaction itself still sends.
            }
            await admission.transport.sendReaction(
                conversationId,
                messageIdentity.sourceId,
                resolved.emoji,
                resolved.action,
                admission.providerEpoch
            );
            return {
                kind: "performed",
                transport: "rcs",
                result: { guid: input.messageGuid, viaPrivateApi: false }
            };
        },

        async editMessage(input) {
            const unsupported = unsupportedIMessageOnly(input.chatGuid, "edit-message", input.messageGuid);
            if (unsupported) return unsupported;
            const result = await deps.imessageTransport().editMessage(input);
            return { kind: "performed", transport: "imessage", result };
        },

        async unsendMessage(input) {
            const unsupported = unsupportedIMessageOnly(input.chatGuid, "unsend-message", input.messageGuid);
            if (unsupported) return unsupported;
            await deps.imessageTransport().unsendMessage(input);
            return { kind: "performed", transport: "imessage" };
        },

        async deleteChat(chatGuid) {
            const unsupported = unsupportedIMessageOnly(chatGuid, "delete-chat");
            if (unsupported) return unsupported;
            await deps.imessageTransport().deleteChat(chatGuid);
            return { kind: "performed", transport: "imessage" };
        },

        async deleteMessage(input) {
            const unsupported = unsupportedIMessageOnly(input.chatGuid, "delete-message", input.messageGuid);
            if (unsupported) return unsupported;
            await deps.imessageTransport().deleteMessage(input);
            return { kind: "performed", transport: "imessage" };
        }
    };
}
