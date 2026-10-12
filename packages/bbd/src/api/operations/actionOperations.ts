import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX, type ContactCardV1 } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation } from "../Operation";
import { BridgeUnavailableError } from "../execute";
import {
    messageDispatchMayHaveOccurred,
    type MessageSender,
    type MultipartPart,
    type SendResult
} from "../../messaging/MessageSender";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../../messaging/idempotencyFingerprint";
import {
    createMessagingGateway,
    type MessagingAttachmentAdmission,
    type MessagingIMessageOnlyResult,
    type MessagingMutationResult,
    type MessagingNewChatAdmission,
    type MessagingReactionResult,
    type MessagingTextSendAdmission
} from "../../messaging/MessagingGateway";
import { buildVCard, contactFileName } from "../../messaging/vcard";
import { buildVLocation, VLOCATION_FILE_NAME } from "../../messaging/vlocation";
import type { RcsSender } from "../../rcs/RcsSender";
import { RCS_TEMP_GUID_MAX_BYTES } from "../../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import { isRcsMessageTargetGuid, isRcsProviderEpoch } from "../../rcs/rcsProviderIdentity";
import type { RcsSidecarConversation } from "../../rcs/rcsTypes";
import type { RcsMediaDispatchGate } from "../../rcs/rcsMediaDispatchGate";
import { RcsUnavailableError } from "./rcsOperations";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
import { IMessageNewChatInputSchema } from "../../private-api/IMessageNewChatCreator";
import {
    IMessageReadStateInvalidTargetError,
    IMessageReadStateUnavailableError,
    isValidIMessageReadStateGuid,
    type IMessageReadStateSender
} from "../../private-api/IMessageReadStateSender";
import {
    IMessageTypingInvalidTargetError,
    IMessageTypingUnavailableError,
    isValidIMessageTypingGuid,
    type IMessageTypingSender
} from "../../private-api/IMessageTypingSender";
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
    IMESSAGE_LOCATION_REPLAY_TTL_MS,
    IMessageLocationUnavailableError
} from "../../private-api/IMessageLocationSender";
import {
    IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES,
    IMessageEditInvalidTargetError,
    IMessageEditUnavailableError,
    type IMessageEditSender
} from "../../private-api/IMessageEditSender";
import {
    IMessageUnsendInvalidTargetError,
    IMessageUnsendUnavailableError,
    type IMessageUnsendSender
} from "../../private-api/IMessageUnsendSender";
import {
    isValidIMessageRemoteDeleteChatGuid,
    isValidIMessageRemoteDeleteMessageGuid,
    IMessageRemoteDeleteInvalidTargetError,
    IMessageRemoteDeleteUnavailableError,
    type IMessageRemoteDeleteSender
} from "../../private-api/IMessageRemoteDeleteSender";
import {
    IMESSAGE_EFFECT_IDS,
    IMESSAGE_EFFECT_REPLAY_TTL_MS,
    IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES,
    IMessageEffectInvalidTargetError,
    IMessageEffectOutcomeUnknownError,
    IMessageEffectUnavailableError,
    type IMessageEffectSender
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
    IMessageMentionUnavailableError,
    type IMessageMentionSender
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
    IMessageFormattedUnavailableError,
    type IMessageFormattedSender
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
    IMessageTextUnavailableError,
    type IMessageTextSender
} from "../../private-api/IMessageTextSender";
import {
    IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES,
    IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS,
    IMessageGroupRenameInvalidTargetError,
    IMessageGroupRenameOutcomeUnknownError,
    IMessageGroupRenameUnavailableError,
    type IMessageGroupRenameSender
} from "../../private-api/IMessageGroupRenameSender";
import {
    assertExistingIMessageGroupPhotoTarget,
    IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS,
    IMessageGroupPhotoOutcomeUnknownError,
    IMessageGroupPhotoUnavailableError,
    type IMessageGroupPhotoSender
} from "../../private-api/IMessageGroupPhotoSender";
import {
    assertIMessageGroupParticipantCandidate,
    IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS,
    IMessageGroupParticipantAddInvalidTargetError,
    IMessageGroupParticipantAddOutcomeUnknownError,
    IMessageGroupParticipantAddUnavailableError,
    IMessageGroupParticipantAddressSchema,
    proveExistingIMessageGroupParticipantRoster,
    type IMessageGroupParticipantAdder
} from "../../private-api/IMessageGroupParticipantAdder";
import {
    assertIMessageGroupParticipantRemovalCandidate,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS,
    IMessageGroupParticipantRemoveOutcomeUnknownError,
    IMessageGroupParticipantRemoveUnavailableError,
    proveExistingIMessageGroupParticipantRemovalRoster,
    type IMessageGroupParticipantRemover
} from "../../private-api/IMessageGroupParticipantRemover";
import {
    IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS,
    IMessageGroupLeaveOutcomeUnknownError,
    IMessageGroupLeaveUnavailableError,
    proveExistingIMessageGroupLeaveRoster,
    type IMessageGroupLeaver
} from "../../private-api/IMessageGroupLeaver";
import type { IMessageAvailabilityReader } from "../../private-api/IMessageAvailabilityReader";
import type { IMessageAccountStatusReader } from "../../private-api/IMessageAccountStatusReader";
import {
    RCS_EXAMPLE_CHAT_GUID,
    RcsClientAttemptGenerationSchema,
    isBoundedTempGuid,
    ContactVCardValueSchema,
    ContactVCardRequiredValueSchema,
    TempGuidInputSchema,
    RequiredTempGuidSchema,
    SendResultSchema,
    IMessageTextResultSchema,
    NarrowSendResultSchema,
    IMessageGroupRenameResultSchema,
    IMessageGroupPhotoRemoveResultSchema,
    IMessageGroupParticipantAddResultSchema,
    IMessageGroupParticipantRemoveResultSchema,
    IMessageGroupLeaveResultSchema,
    RcsAttemptAwareSendResultSchema,
    NewChatResultSchema,
    IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR,
    StartedTypingResultSchema,
    StoppedTypingResultSchema,
    IMESSAGE_TYPING_ERRORS,
    IMESSAGE_READ_STATE_ERRORS,
    IMESSAGE_EDIT_ERRORS,
    IMESSAGE_UNSEND_ERRORS,
    IMESSAGE_REMOTE_DELETE_ERRORS,
    IMESSAGE_EFFECT_ERRORS,
    IMESSAGE_MENTION_ERRORS,
    IMESSAGE_FORMATTED_MESSAGE_ERRORS,
    IMESSAGE_PLAIN_TEXT_ERRORS,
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
    UNSUPPORTED_RCS_REACTION_ERROR,
    UNSUPPORTED_RCS_ACTION_ERRORS,
    RCS_UNAVAILABLE_OPERATION_ERROR,
    actionOperationErrors,
    UnsupportedRcsReactionError,
    UnsupportedRcsActionError,
    ATTACHMENT_STAGING_ERRORS,
    ATTACHMENT_DISPATCH_ERRORS,
    IMESSAGE_CONTACT_ERRORS,
    IMESSAGE_REPLY_ERRORS,
    IMESSAGE_LOCATION_ERRORS,
    IMessageContactInvalidTargetError,
    IMessageContactTooLargeError,
    IMessageReplyInvalidTargetError,
    IMessageLocationInvalidTargetError,
    type IdempotentActionName
} from "./actionOperationContracts";
// Re-exported because src/index.ts and test/actionOperations.test.ts get these two from this file.
export { ACTION_OPERATION_ERROR_CAPABILITIES, UNSUPPORTED_RCS_ACTION_ERRORS } from "./actionOperationContracts";

/**
 * The narrow {@link ChatReader} slice used to prove exact chat/message targets immediately before
 * dedicated helper dispatch. The concrete reader satisfies it structurally and tests can fake it.
 */
export interface ChatBackReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
    /** Optional for compatibility compositions; narrow replies fail closed when this proof is absent. */
    hasMessageInChat?(chatGuid: string, messageGuid: string): boolean;
    /** Optional for compatibility compositions; narrow edits fail closed when this proof is absent. */
    isMessageEligibleForEdit?(chatGuid: string, messageGuid: string, nowUnixMs: number): boolean;
    /** Optional for compatibility compositions; narrow unsends fail closed when this proof is absent. */
    isMessageEligibleForUnsend?(chatGuid: string, messageGuid: string, nowUnixMs: number): boolean;
}

/** The narrow cache slice `new-chat` needs to persist a freshly created RCS conversation. */
export interface RcsChatCache {
    upsertConversation(conv: RcsSidecarConversation): void;
}

export interface ActionOperationDeps {
    sender: MessageSender;
    /** Independently gated fixed-action iMessage edit command; never the broad MessageSender. */
    imessageEdit?: IMessageEditSender;
    /** Independently gated fixed-action iMessage unsend command; never the broad MessageSender. */
    imessageUnsend?: IMessageUnsendSender;
    /** Independently gated whole-message deletion; never part deletion or whole-chat deletion. */
    imessageRemoteDelete?: IMessageRemoteDeleteSender;
    /** Independently gated fixed-action expressive iMessage send; never the broad MessageSender. */
    imessageEffect?: IMessageEffectSender;
    /** Independently gated bounded mention send to one exact existing iMessage group. */
    imessageMention?: IMessageMentionSender;
    /** Independently gated bounded formatting send to one exact existing one-to-one iMessage chat. */
    imessageFormatted?: IMessageFormattedSender;
    /** Explicit canonical-GUID plain-text send; never changes the AppleScript route's semantics. */
    imessageText?: IMessageTextSender;
    /** Independently gated fixed-action exact iMessage group rename. */
    imessageGroupRename?: IMessageGroupRenameSender;
    /** Independently gated exact-group photo set/remove commands. */
    imessageGroupPhoto?: IMessageGroupPhotoSender;
    /** Independently gated exact-roster addition of one canonical iMessage group participant. */
    imessageGroupParticipantAdd?: IMessageGroupParticipantAdder;
    /** Independently gated exact-roster removal of one canonical iMessage group participant. */
    imessageGroupParticipantRemove?: IMessageGroupParticipantRemover;
    /** Independently gated exact-roster leave of one existing iMessage group. */
    imessageGroupLeave?: IMessageGroupLeaver;
    /** Read-only exact target reachability proof used before participant mutation. */
    imessageAvailability?: IMessageAvailabilityReader;
    /** Read-only vetted local aliases used to prevent inviting the signed-in account. */
    imessageAccountStatus?: IMessageAccountStatusReader;
    /** Independently gated fixed-action iMessage read/unread command; never the broad MessageSender. */
    imessageReadState?: IMessageReadStateSender;
    /** Independently gated fixed-action iMessage typing command; never the broad MessageSender. */
    imessageTyping?: IMessageTypingSender;
    /** Read-only chat.db reader — used to return the updated chat after a group mutation. */
    chatReader: ChatBackReader;
    /**
     * The RCS outbound router. RCS identities are classified before this dependency is checked:
     * when present and enabled they go through the sidecar; when absent or disabled they fail with
     * a typed unavailable result and can never fall through to the iMessage {@link MessageSender}.
     */
    rcsSender?: RcsSender;
    /** Cache written when `new-chat` creates an RCS conversation, so the read path sees it. */
    rcsCache?: RcsChatCache;
    /** Live `rcsEnabled` gate — the master switch for all RCS routing below. */
    rcsEnabled?: () => boolean;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Enables the immediate-ack path in `send-attachment` (mirrors the streamed
     * upload route): reply the moment the send is dispatched, relay in the background, and surface a
     * send-phase failure asynchronously instead of holding the request open. Optional — when absent
     * (or no tempGuid) `send-attachment` stays synchronous so a failure still 500s.
     */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
    /**
     * Shared capacity for every in-memory RCS media relay, including the streamed upload route.
     * RCS attachment dispatch fails closed when this is absent so a custom composition cannot
     * silently restore unbounded background retention.
     */
    rcsMediaDispatchGate?: Pick<RcsMediaDispatchGate, "acquire">;
    /**
     * Dedup cache for outbound sends, keyed by the client `tempGuid`. When present, a retried
     * `send-message`/`send-attachment` carrying a tempGuid the server has already handled replays
     * the first ack instead of sending the message twice. Optional — absent (or a request with no
     * tempGuid) behaves exactly as before (no dedup).
     */
    idempotency?: IdempotencyCache<unknown>;
    /**
     * Live "is the sidecar CHILD PROCESS up" probe (`RcsSidecarService.isRunning`). The send
     * paths check it before dialing the sidecar so a send during a supervisor restart window
     * fails FAST with a typed {@link BridgeUnavailableError} (→ 503 retryable) instead of an
     * ECONNREFUSED "fetch failed" 500. Optional — absent skips the pre-flight (tests, or a
     * dev wiring without the supervisor); the transport-level wrap in RcsSender still catches
     * the refusal, just with a less specific message.
     */
    rcsReady?: () => boolean;
    /** Exact provider epoch accepted by the process-local RCS identity gate. */
    rcsProviderEpoch?: () => string | undefined;
    /** Injectable wall clock for the bounded iMessage edit-window proof. */
    now?: () => number;
}

/**
 * Wrap a send handler body so a retried request with the same `tempGuid` replays the first ack
 * rather than sending twice. No tempGuid (or no cache wired) → run the body directly, unchanged.
 *
 * A body whose send fails calls `lease.retainRejection()` when the send may still have happened.
 * That holds the key, so a retry with the same tempGuid is refused instead of sending again. The
 * bodies below use three different rules for this on purpose, so a new body should copy the rule
 * of the sibling it most resembles:
 * - MessageSender sends (send-message's reply branch, send-contact's iMessage branch and
 *   send-location) hold the key when `messageDispatchMayHaveOccurred(error)` is true.
 * - Dedicated helper commands (send-imessage-effect, -mention and -formatted-message,
 *   rename-imessage-group, add/remove-imessage-group-participant, leave-chat and
 *   remove-group-icon) hold it only for that command's own outcome-unknown error.
 * - send-imessage-text holds it for every error except its three pre-dispatch errors (invalid
 *   target, unavailable, rejected) and reports the others as outcome unknown.
 * Bodies that pass the lease to a gateway `dispatch` follow the rules in MessagingGateway.ts.
 */
function withIdempotency<T>(
    deps: ActionOperationDeps,
    tempGuid: string | undefined,
    operation: IdempotentActionName,
    payload: unknown,
    run: (lease?: IdempotencyLease) => Promise<T>
): Promise<T> {
    if (!tempGuid || !deps.idempotency) return run(undefined);
    const semanticPayload =
        payload !== null && typeof payload === "object" && !Array.isArray(payload)
            ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "clientAttemptGeneration"))
            : payload;
    return deps.idempotency.run(
        tempGuid,
        idempotencyFingerprint(operation, semanticPayload),
        run as (lease: IdempotencyLease) => Promise<unknown>
    ) as Promise<T>;
}

/**
 * Refuse with 503 idempotency_persistence_unavailable unless the retry ledger is durable, that is,
 * it survives a restart. `message` names the missing protection for the operation.
 */
function requireDurableSendLedger(deps: ActionOperationDeps, message: string): void {
    if (!deps.idempotency?.hasDurablePersistence()) {
        throw new IdempotencyCacheError("idempotency_persistence_unavailable", message);
    }
}

function validateSendAttemptInput(tempGuid: string | undefined, clientAttemptGeneration: number | undefined): void {
    if (tempGuid && !isBoundedTempGuid(tempGuid)) {
        throw new IdempotencyCacheError(
            "idempotency_key_invalid",
            `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
        );
    }
    if (clientAttemptGeneration !== undefined && !tempGuid) {
        throw new IdempotencyCacheError(
            "idempotency_key_invalid",
            "clientAttemptGeneration requires a non-empty tempGuid"
        );
    }
}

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

/**
 * The write/action operations — send, react, typing, mark-read, edit, unsend —
 * the legacy `actions.ts` / socket handlers, defined once on the Phase 4 layer and
 * routed through the messaging gateway. Production supports AppleScript for plain iMessage text,
 * dedicated narrow edit/unsend adapters, and the reviewed RCS sidecar where applicable. Other
 * retained helper-only compatibility actions fail closed because the broad transport is retired.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    const now = deps.now ?? (() => Date.now());
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender,
        rcsEnabled: () => deps.rcsEnabled?.() ?? false,
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        cacheRcsConversation: conversation => deps.rcsCache?.upsertConversation(conversation),
        mediaDispatchGate: deps.rcsMediaDispatchGate,
        onRcsSendError: deps.onRcsSendError
    });
    const setIMessageTyping = async (chatGuid: string, active: boolean): Promise<void> => {
        if (!isValidIMessageTypingGuid(chatGuid)) throw new IMessageTypingInvalidTargetError();
        const typing = deps.imessageTyping;
        if (!typing?.isConnected()) throw new IMessageTypingUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper must repeat exact-existing-chat validation at dispatch time.
        // Unlike the other exact-chat checks in this file, a failed read is not caught here, so it
        // still answers a generic 500. Answering 503 would change a public answer, so that is left
        // for its own change.
        const chat = deps.chatReader.getChatByGuid(chatGuid);
        if (!isExactIMessageChat(chat, chatGuid, "direct")) throw new IMessageTypingInvalidTargetError();
        await typing.setTyping(chatGuid, active);
    };
    const setIMessageReadState = async (chatGuid: string, read: boolean): Promise<void> => {
        if (!isValidIMessageReadStateGuid(chatGuid)) throw new IMessageReadStateInvalidTargetError();
        const readState = deps.imessageReadState;
        if (!readState?.isConnected()) throw new IMessageReadStateUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper repeats exact-existing-chat validation before changing Messages.
        const chat = readChatRowOrThrow(deps.chatReader, chatGuid, () => new IMessageReadStateUnavailableError());
        if (!isExactIMessageChat(chat, chatGuid, "direct")) throw new IMessageReadStateInvalidTargetError();
        await readState.setReadState(chatGuid, read);
    };
    // A refused RCS route maps "rcs-bridge-unavailable" to bridge_unavailable, and any other
    // reason ("rcs-disabled-or-unwired") to rcs_unavailable.
    const rcsRefusalError = (reason: Extract<MessagingMutationResult, { kind: "unavailable" }>["reason"]): Error => {
        if (reason === "rcs-bridge-unavailable") return new BridgeUnavailableError();
        return new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requirePerformedMessagingMutation = (result: MessagingMutationResult): void => {
        if (result.kind === "performed") return;
        if (result.kind === "unsupported") {
            throw new UnsupportedRcsActionError(result.action);
        }
        throw rcsRefusalError(result.reason);
    };
    const requirePerformedMessagingReaction = (result: MessagingReactionResult): SendResult => {
        if (result.kind === "performed") return result.result;
        if (result.kind === "unsupported") throw new UnsupportedRcsReactionError();
        throw rcsRefusalError(result.reason);
    };
    const requireAdmittedMessagingTextSend = (
        result: MessagingTextSendAdmission
    ): Extract<MessagingTextSendAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        throw rcsRefusalError(result.reason);
    };
    const requireAdmittedMessagingNewChat = (
        result: MessagingNewChatAdmission
    ): Extract<MessagingNewChatAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        throw rcsRefusalError(result.reason);
    };
    const requireAdmittedMessagingAttachment = (
        result: MessagingAttachmentAdmission
    ): Extract<MessagingAttachmentAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        throw rcsRefusalError(result.reason);
    };
    const requirePerformedIMessageOnlyMutation = (result: MessagingIMessageOnlyResult): void => {
        if (result.kind === "performed") return;
        throw new UnsupportedRcsActionError(result.action);
    };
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
                    if (input.partIndex !== 0) {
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
            errors: actionOperationErrors("send-message", IMESSAGE_REPLY_ERRORS),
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
                if (input.selectedMessageGuid !== undefined) {
                    if (!input.tempGuid) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            "iMessage replies require a non-empty tempGuid"
                        );
                    }
                    if (!deps.idempotency) throw new IMessageReplyUnavailableError();
                    return withIdempotency(deps, input.tempGuid, "send-message", input, async lease => {
                        if (!deps.sender.canSendNarrowReply()) throw new IMessageReplyUnavailableError();
                        let row: Record<string, unknown> | undefined;
                        let targetBelongsToChat: boolean;
                        try {
                            row = deps.chatReader.getChatByGuid(input.chatGuid);
                            targetBelongsToChat =
                                deps.chatReader.hasMessageInChat?.(input.chatGuid, input.selectedMessageGuid!) === true;
                        } catch {
                            throw new IMessageReplyUnavailableError();
                        }
                        if (
                            !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                            Array.from(input.chatGuid).some(
                                character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                            ) ||
                            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                            Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid ||
                            !isExactIMessageChat(row, input.chatGuid, "direct") ||
                            !targetBelongsToChat
                        ) {
                            throw new IMessageReplyInvalidTargetError();
                        }
                        try {
                            lease?.retainSuccessFor(IMESSAGE_REPLY_REPLAY_TTL_MS);
                            return await deps.sender.sendNarrowReply({
                                chatGuid: input.chatGuid,
                                messageGuid: input.selectedMessageGuid!,
                                partIndex: 0,
                                text: input.text!
                            });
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
                if (!deps.idempotency || !deps.sender.canSendNarrowContact()) {
                    throw new IMessageContactUnavailableError();
                }
                const row = readChatRowOrThrow(
                    deps.chatReader,
                    input.chatGuid,
                    () => new IMessageContactUnavailableError()
                );
                if (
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
                    if (!deps.sender.canSendNarrowLocation()) throw new IMessageLocationUnavailableError();

                    const row = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageLocationUnavailableError()
                    );
                    if (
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
                    partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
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
            errors: actionOperationErrors("send-reaction", [UNSUPPORTED_RCS_REACTION_ERROR]),
            examples: [
                {
                    name: "sent-rcs-reaction",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        reactionType: "love",
                        messageGuid: "example-message-guid"
                    },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                }
            ],
            summary: "Send an RCS reaction or a separately gated classic iMessage tapback on exact part zero",
            handler: async (_ctx, input) => {
                return requirePerformedMessagingReaction(
                    await messagingGateway.sendReaction({
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid,
                        reactionType: input.reactionType,
                        reactionEmoji: input.reactionEmoji,
                        partIndex: input.partIndex
                    })
                );
            }
        }),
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
                    if (
                        !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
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
                    if (!isExactIMessageChat(chat, input.chatGuid, "direct")) {
                        throw new IMessageEffectInvalidTargetError();
                    }

                    const effects = deps.imessageEffect;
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
                    if (!isValidIMessageMentionChatGuid(input.chatGuid)) {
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
            summary: "Send bounded formatted text to one proven existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                requireDurableSendLedger(deps, "durable formatted iMessage retry protection is unavailable");
                return withIdempotency(deps, input.tempGuid, "send-imessage-formatted-message", input, async lease => {
                    if (!isValidIMessageFormattedChatGuid(input.chatGuid)) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    const chat = readChatRowOrThrow(
                        deps.chatReader,
                        input.chatGuid,
                        () => new IMessageFormattedUnavailableError()
                    );
                    if (!isExactIMessageChat(chat, input.chatGuid, "direct")) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    const formatted = deps.imessageFormatted;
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
        }),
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
