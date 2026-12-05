/**
 * What actionOperations.ts and the four feature files (sendOperations.ts, imessageSendOperations.ts,
 * chatOperations.ts and messageChangeOperations.ts) share: the dependencies they are built from
 * (ActionOperationDeps), the three retry-ledger helpers, and createActionHelpers, which
 * buildActionOperations calls once to make the messaging gateway and the small helpers that three
 * of the feature files use.
 */
import { BridgeUnavailableError } from "../execute";
import { restoredChatKind } from "../../private-api/IMessageRestoredFeatures";
import type { MessageSender, SendResult } from "../../messaging/MessageSender";
import { IdempotencyCacheError, type IdempotencyCache, type IdempotencyLease } from "../../messaging/IdempotencyCache";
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
import type { RcsSender } from "../../rcs/RcsSender";
import { createRcsChatFinder } from "../../messaging/RcsChatFinder";
import { RCS_TEMP_GUID_MAX_BYTES } from "../../rcs/rcsAttemptCorrelation";
import type { RcsSidecarConversation } from "../../rcs/rcsTypes";
import type { RcsMediaDispatchGate } from "../../rcs/rcsMediaDispatchGate";
import { RcsUnavailableError } from "./rcsOperations";
import { isExactIMessageChat, readChatRowOrThrow } from "../../data/imessage/exactIMessageChat";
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
import type { IMessageEditSender } from "../../private-api/IMessageEditSender";
import type { IMessageUnsendSender } from "../../private-api/IMessageUnsendSender";
import type { IMessageRemoteDeleteSender } from "../../private-api/IMessageRemoteDeleteSender";
import type { IMessageEffectSender } from "../../private-api/IMessageEffectSender";
import type { IMessageMentionSender } from "../../private-api/IMessageMentionSender";
import type { IMessageFormattedSender } from "../../private-api/IMessageFormattedSender";
import type { IMessageTextSender } from "../../private-api/IMessageTextSender";
import type { IMessageGroupRenameSender } from "../../private-api/IMessageGroupRenameSender";
import type { IMessageGroupPhotoSender } from "../../private-api/IMessageGroupPhotoSender";
import type { IMessageGroupParticipantAdder } from "../../private-api/IMessageGroupParticipantAdder";
import type { IMessageGroupParticipantRemover } from "../../private-api/IMessageGroupParticipantRemover";
import type { IMessageGroupLeaver } from "../../private-api/IMessageGroupLeaver";
import type { IMessageAvailabilityReader } from "../../private-api/IMessageAvailabilityReader";
import type { IMessageAccountStatusReader } from "../../private-api/IMessageAccountStatusReader";
import {
    RCS_UNAVAILABLE_OPERATION_ERROR,
    UnsupportedRcsActionError,
    UnsupportedRcsReactionError,
    isBoundedTempGuid,
    type IdempotentActionName
} from "./actionOperationContracts";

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
    isMessageEligibleForEdit?(
        chatGuid: string,
        messageGuid: string,
        nowUnixMs: number,
        chatKind?: "direct" | "group"
    ): boolean;
    /** Optional for compatibility compositions; narrow unsends fail closed when this proof is absent. */
    isMessageEligibleForUnsend?(
        chatGuid: string,
        messageGuid: string,
        nowUnixMs: number,
        chatKind?: "direct" | "group"
    ): boolean;
}

/**
 * The narrow cache slice RCS sends need: `new-chat` persists a freshly created conversation, every
 * send may mint a UUID tmpID for its attempt (RcsCacheStore.mintOutboundTmpId), and a file send
 * whose background call fails asks whether Google's copy of it is already stored. All three are
 * required, so a cache wrapper without them does not compile.
 */
export interface RcsChatCache {
    upsertConversation(conv: RcsSidecarConversation): void;
    mintOutboundTmpId(input: {
        providerEpoch: string;
        conversationId: string;
        correlation: string;
    }): string | undefined;
    /** True when Google's copy of the send with this tmpID is already stored. */
    outboundCopyStored(tmpId: string): boolean;
    /** RCS remote delete only; a cache without these two refuses every delete as an invalid target. */
    getMessage?(id: string): { conversationID: string; statusRaw: string } | undefined;
    markMessageDeleted?(id: string): void;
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
 * action bodies use three different rules for this on purpose, so a new body should copy the rule
 * of the sibling it most resembles:
 * - MessageSender sends (send-message's reply branch, send-contact's iMessage branch,
 *   send-location and send-reaction's keyed iMessage tapbacks) hold the key when
 *   `messageDispatchMayHaveOccurred(error)` is true.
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

/**
 * The three retry-ledger helpers above, used by sendOperations.ts, imessageSendOperations.ts and
 * chatOperations.ts.
 */
export { requireDurableSendLedger, validateSendAttemptInput, withIdempotency };

/**
 * Made once per buildActionOperations call and shared by sendOperations.ts, chatOperations.ts and
 * messageChangeOperations.ts: the clock, the messaging gateway, the iMessage typing and read-state
 * helpers, and the checks that turn a refused gateway result into the matching error.
 */
export function createActionHelpers(deps: ActionOperationDeps) {
    const now = deps.now ?? (() => Date.now());
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender,
        rcsEnabled: () => deps.rcsEnabled?.() ?? false,
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        cacheRcsConversation: conversation => deps.rcsCache?.upsertConversation(conversation),
        mintRcsTmpId: input => deps.rcsCache?.mintOutboundTmpId(input),
        rcsCopyStored: tmpId => deps.rcsCache?.outboundCopyStored(tmpId) ?? false,
        rcsMessageConversation: messageId => {
            const stored = deps.rcsCache?.getMessage?.(messageId);
            // A message already recorded as deleted is no longer a target.
            return stored && stored.statusRaw !== "MESSAGE_DELETED" ? stored.conversationID : undefined;
        },
        markRcsMessageDeleted: messageId => deps.rcsCache?.markMessageDeleted?.(messageId),
        mediaDispatchGate: deps.rcsMediaDispatchGate,
        onRcsSendError: deps.onRcsSendError
    });
    // Same live gates as the gateway's RCS new-chat, without its send (RcsChatFinder.ts).
    const rcsChatFinder = createRcsChatFinder({
        rcsTransport: () => deps.rcsSender,
        rcsEnabled: () => deps.rcsEnabled?.() ?? false,
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        cacheRcsConversation: conversation => deps.rcsCache?.upsertConversation(conversation)
    });
    const setIMessageTyping = async (chatGuid: string, active: boolean): Promise<void> => {
        if (!isValidIMessageTypingGuid(chatGuid)) throw new IMessageTypingInvalidTargetError();
        const typing = deps.imessageTyping;
        if (!typing?.isConnected()) throw new IMessageTypingUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper must repeat exact-existing-chat validation at dispatch time.
        const chat = readChatRowOrThrow(deps.chatReader, chatGuid, () => new IMessageTypingUnavailableError());
        if (!isExactIMessageChat(chat, chatGuid, "direct")) throw new IMessageTypingInvalidTargetError();
        await typing.setTyping(chatGuid, active);
    };
    const setIMessageReadState = async (chatGuid: string, read: boolean): Promise<void> => {
        const groupReadState = deps.sender.restored?.groupReadState;
        if (restoredChatKind(chatGuid) === "group" && groupReadState?.isConnected() === true) {
            // FP-006: a group read state uses its own command, only while its switch is on, and
            // only for a chat.db-proven iMessage group. With the switch off the reviewed path
            // below refuses a group exactly as before.
            const chat = readChatRowOrThrow(deps.chatReader, chatGuid, () => new IMessageReadStateUnavailableError());
            if (!isExactIMessageChat(chat, chatGuid, "group")) throw new IMessageReadStateInvalidTargetError();
            await groupReadState.setReadState(chatGuid, read);
            return;
        }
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
    return {
        now,
        messagingGateway,
        rcsChatFinder,
        rcsRefusalError,
        setIMessageTyping,
        setIMessageReadState,
        requirePerformedMessagingMutation,
        requirePerformedMessagingReaction,
        requireAdmittedMessagingTextSend,
        requireAdmittedMessagingNewChat,
        requireAdmittedMessagingAttachment,
        requirePerformedIMessageOnlyMutation
    };
}

/**
 * What createActionHelpers returns. sendOperations.ts, chatOperations.ts and
 * messageChangeOperations.ts each take the parts they use.
 */
export type ActionHelpers = ReturnType<typeof createActionHelpers>;
