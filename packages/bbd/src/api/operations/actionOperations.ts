import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX, type ContactCardV1 } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { BridgeUnavailableError, NotFoundError } from "../execute";
import type { MessageSender, MultipartPart, SendResult } from "../../messaging/MessageSender";
import {
    IdempotencyCacheError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../../messaging/idempotencyFingerprint";
import {
    createMessagingGateway,
    type MessagingAttachmentAdmission,
    type MessagingEditResult,
    type MessagingIMessageOnlyResult,
    type MessagingMutationResult,
    type MessagingNewChatAdmission,
    type MessagingReactionResult,
    type MessagingTextSendAdmission,
    type UnsupportedRcsActionName
} from "../../messaging/MessagingGateway";
import { buildVCard, contactFileName } from "../../messaging/vcard";
import { serializeChat } from "../../serialize/chatSerializer";
import type { RcsSender } from "../../rcs/RcsSender";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid } from "../../rcs/rcsMapping";
import type { RcsSidecarConversation } from "../../rcs/rcsTypes";
import type { RcsMediaDispatchGate } from "../attachmentUploadRoutes";
import { RcsUnavailableError } from "./rcsOperations";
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

const RcsAttemptGuidSchema = z
    .string()
    .uuid()
    .max(RCS_ATTEMPT_GUID_MAX_CHARS)
    .describe("Server-owned UUID for the admitted RCS physical send attempt; omitted for iMessage results.");
const RcsClientAttemptGenerationSchema = z
    .number()
    .int()
    .min(1)
    .max(RCS_CLIENT_ATTEMPT_GENERATION_MAX)
    .describe("App-owned retry generation; requires a nonempty tempGuid and is round-tripped for RCS.");
const isBoundedTempGuid = (value: string): boolean =>
    Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
    Buffer.from(value, "utf8").toString("utf8") === value;
const TempGuidInputSchema = z
    .string()
    .describe(`Logical send identity; well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes.`);
const RcsTempGuidResultSchema = z
    .string()
    .min(1)
    .refine(isBoundedTempGuid, {
        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
    });
const SendResultSchema = z
    .object({
        guid: z.string().min(1).optional(),
        viaPrivateApi: z.boolean()
    })
    .strict();
const RcsAttemptAwareSendResultSchema = z.union([
    SendResultSchema,
    z
        .object({
            guid: z.string().min(1),
            viaPrivateApi: z.literal(false),
            attemptGuid: RcsAttemptGuidSchema,
            clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
        })
        .strict()
]);
const NewChatResultSchema = z.union([
    z.object({ guid: z.string().min(1) }).strict(),
    z
        .object({
            guid: z.string().min(1),
            tempGuid: RcsTempGuidResultSchema,
            attemptGuid: RcsAttemptGuidSchema,
            clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
        })
        .strict()
]);
const IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR = {
    status: 503,
    type: "imessage_new_chat_unavailable",
    retryable: true,
    description: "The narrow iMessage new-chat helper is not admitted or is disconnected.",
    exampleMessage: "iMessage new-chat helper is temporarily unavailable",
    fallbackMessage: "iMessage new-chat helper is temporarily unavailable"
} as const satisfies OperationErrorContract;
const StartedTypingResultSchema = z.object({ typing: z.literal(true) }).strict();
const StoppedTypingResultSchema = z.object({ typing: z.literal(false) }).strict();
const IMESSAGE_TYPING_ERRORS = [
    {
        status: 400,
        type: "imessage_typing_invalid_target",
        retryable: false,
        description: "The target is not an existing one-to-one iMessage chat or its GUID is malformed.",
        fallbackMessage: "The iMessage typing target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_typing_unavailable",
        retryable: true,
        description: "No typing command was dispatched because the narrow helper is disabled or disconnected.",
        fallbackMessage: "iMessage typing is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_typing_rejected",
        retryable: false,
        description: "The helper rejected the fixed typing command.",
        fallbackMessage: "The iMessage typing command was rejected"
    },
    {
        status: 409,
        type: "imessage_typing_outcome_unknown",
        retryable: false,
        description: "A typing command may have run, but its acknowledgement was lost.",
        fallbackMessage: "The iMessage typing outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_READ_STATE_ERRORS = [
    {
        status: 400,
        type: "imessage_read_state_invalid_target",
        retryable: false,
        description: "The target is not an existing one-to-one iMessage chat or its GUID is malformed.",
        fallbackMessage: "The iMessage read-state target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_read_state_unavailable",
        retryable: true,
        description: "No read-state command was dispatched because the narrow helper is disabled or disconnected.",
        fallbackMessage: "iMessage read state is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_read_state_rejected",
        retryable: false,
        description: "The helper rejected the fixed read-state command.",
        fallbackMessage: "The iMessage read-state command was rejected"
    },
    {
        status: 409,
        type: "imessage_read_state_outcome_unknown",
        retryable: false,
        description: "A read-state command may have run, but its acknowledgement was lost.",
        fallbackMessage: "The iMessage read-state outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const ReadResultSchema = z.object({ read: z.literal(true) }).strict();
const UnsentResultSchema = z.object({ unsent: z.literal(true) }).strict();
const LeftResultSchema = z.object({ left: z.literal(true) }).strict();
const RemovedResultSchema = z.object({ removed: z.literal(true) }).strict();
const UnreadResultSchema = z.object({ unread: z.literal(true) }).strict();
const DeletedResultSchema = z.object({ deleted: z.literal(true) }).strict();
const NullableFiniteNumber = z.number().finite().nullable();
const ChatHandleSchema = z
    .object({
        address: z.string(),
        country: z.string().nullable(),
        uncanonicalizedId: z.string().nullable(),
        service: z.string().nullable()
    })
    .strict();
const ChatReadBackSchema = z
    .object({
        guid: z.string(),
        chatIdentifier: z.string().nullable(),
        displayName: z.string().nullable(),
        style: NullableFiniteNumber,
        isArchived: z.boolean(),
        groupId: z.string().nullable(),
        participants: z.array(ChatHandleSchema).optional(),
        backgroundChannelGuid: z.string().nullable().optional(),
        lastReadMessageTimestamp: NullableFiniteNumber.optional()
    })
    .strict();
const ChatReadBackResultSchema = z.object({ chat: ChatReadBackSchema }).strict();
const CHAT_READBACK_NOT_FOUND_ERROR = {
    status: 404,
    description: "The mutated chat could not be read back by guid.",
    retryable: false,
    exampleMessage: "no chat with guid iMessage;+;example-group"
} as const;
const UNSUPPORTED_RCS_REACTION_ERROR = {
    status: 400,
    type: "unsupported_rcs_reaction",
    retryable: false,
    description: "The selected tapback has no representation supported by RCS.",
    exampleMessage: "This tapback is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_STOP_TYPING_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no stop-typing capability.",
    exampleMessage: "Stopping typing is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_MARK_UNREAD_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no mark-unread capability.",
    exampleMessage: "Marking a chat unread is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_MUTATION_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no edit, unsend, group-management, or delete capability for this action.",
    exampleMessage: "This action is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

/**
 * Complete inventory of action operations that must reject an RCS chat/message before any
 * iMessage-helper dispatch. The operation descriptors, gateway result adapter, and OpenAPI
 * regression share its exported action union so a newly classified unsupported action cannot
 * silently omit its public error contract.
 */
export const UNSUPPORTED_RCS_ACTION_ERRORS = {
    "stop-typing": UNSUPPORTED_RCS_STOP_TYPING_ERROR,
    "mark-chat-unread": UNSUPPORTED_RCS_MARK_UNREAD_ERROR,
    "edit-message": UNSUPPORTED_RCS_MUTATION_ERROR,
    "unsend-message": UNSUPPORTED_RCS_MUTATION_ERROR,
    "rename-chat": UNSUPPORTED_RCS_MUTATION_ERROR,
    "update-participant": UNSUPPORTED_RCS_MUTATION_ERROR,
    "leave-chat": UNSUPPORTED_RCS_MUTATION_ERROR,
    "remove-group-icon": UNSUPPORTED_RCS_MUTATION_ERROR,
    "delete-chat": UNSUPPORTED_RCS_MUTATION_ERROR,
    "delete-message": UNSUPPORTED_RCS_MUTATION_ERROR
} as const satisfies Record<UnsupportedRcsActionName, OperationErrorContract>;

const RCS_UNAVAILABLE_OPERATION_ERROR = {
    status: 503,
    type: "rcs_unavailable",
    retryable: true,
    description: "The RCS bridge is disabled, unavailable, or not wired for this action.",
    exampleMessage: "The RCS bridge is temporarily unavailable. Try again in a moment.",
    fallbackMessage: "The RCS bridge is temporarily unavailable. Try again in a moment."
} as const satisfies OperationErrorContract;

const BRIDGE_UNAVAILABLE_OPERATION_ERROR = {
    status: 503,
    type: "bridge_unavailable",
    retryable: true,
    description: "The RCS bridge is restarting and cannot accept this action yet.",
    exampleMessage: "the RCS bridge is restarting — retry shortly",
    fallbackMessage: "the RCS bridge is restarting — retry shortly"
} as const satisfies OperationErrorContract;

const IDEMPOTENCY_OPERATION_ERRORS = [
    {
        status: 400,
        type: "idempotency_key_invalid",
        retryable: false,
        description: "The supplied idempotency key is oversized or malformed, or a retry generation lacks a key.",
        exampleMessage: "the idempotency key is invalid",
        fallbackMessage: "the idempotency key is invalid"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        exampleMessage: "the idempotency key was already used for a different request",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded idempotency ledger has no capacity for another send.",
        exampleMessage: "idempotency capacity is temporarily exhausted",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        exampleMessage: "idempotency persistence is temporarily unavailable",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    },
    {
        status: 500,
        type: "idempotency_outcome_unknown",
        retryable: false,
        description: "The original send may have occurred, so this idempotency key is held fail-closed.",
        exampleMessage: "the original send outcome is unknown; the same idempotency key was not dispatched again",
        fallbackMessage: "the original send outcome is unknown; the same idempotency key was not dispatched again"
    }
] as const satisfies readonly OperationErrorContract[];

/**
 * Inventory of action handlers that can use the bridge-readiness or idempotency helpers below.
 * Helper arguments are narrowed from this map, while operation metadata is generated from the
 * same source. A newly capable action therefore cannot compile until it joins this inventory, and
 * the contract regression test verifies that every inventoried action publishes the matching
 * runtime/OpenAPI errors.
 */
export const ACTION_OPERATION_ERROR_CAPABILITIES = {
    "send-message": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "new-chat": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-attachment": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-contact": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-reaction": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "start-typing": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "mark-chat-read": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false }
} as const satisfies Record<
    string,
    { rcsUnavailable: boolean; bridgeUnavailable: boolean; idempotency: boolean }
>;

type ActionErrorCapabilityName = keyof typeof ACTION_OPERATION_ERROR_CAPABILITIES;
type ActionNameWithCapability<Capability extends "rcsUnavailable" | "bridgeUnavailable" | "idempotency"> = {
    [Name in ActionErrorCapabilityName]: (typeof ACTION_OPERATION_ERROR_CAPABILITIES)[Name][Capability] extends true
        ? Name
        : never;
}[ActionErrorCapabilityName];
type IdempotentActionName = ActionNameWithCapability<"idempotency">;

function actionOperationErrors(
    name: ActionErrorCapabilityName,
    additional: readonly OperationErrorContract[] = []
): readonly OperationErrorContract[] {
    const capabilities = ACTION_OPERATION_ERROR_CAPABILITIES[name];
    return [
        ...(capabilities.rcsUnavailable ? [RCS_UNAVAILABLE_OPERATION_ERROR] : []),
        ...(capabilities.bridgeUnavailable ? [BRIDGE_UNAVAILABLE_OPERATION_ERROR] : []),
        ...(capabilities.idempotency ? IDEMPOTENCY_OPERATION_ERRORS : []),
        ...additional
    ];
}

class UnsupportedRcsReactionError extends Error {
    readonly status = UNSUPPORTED_RCS_REACTION_ERROR.status;
    readonly type = UNSUPPORTED_RCS_REACTION_ERROR.type;

    constructor() {
        super(UNSUPPORTED_RCS_REACTION_ERROR.exampleMessage);
        this.name = "UnsupportedRcsReactionError";
    }
}

class UnsupportedRcsActionError extends Error {
    readonly status = 400;
    readonly type = "unsupported_rcs_action";

    constructor(action: UnsupportedRcsActionName) {
        super(UNSUPPORTED_RCS_ACTION_ERRORS[action].exampleMessage);
        this.name = "UnsupportedRcsActionError";
    }
}

const ATTACHMENT_DISPATCH_ERRORS = [
    {
        status: 413,
        description: "The decoded attachment exceeds the bounded staging request capacity.",
        type: "staging_request_too_large",
        retryable: false,
        exampleMessage: "upload exceeds the maximum staging capacity"
    },
    {
        status: 503,
        description: "The aggregate attachment staging quota is temporarily exhausted.",
        type: "staging_quota_exceeded",
        retryable: true,
        exampleMessage: "upload staging capacity is temporarily exhausted"
    },
    {
        status: 503,
        description: "The attachment staging object-count limit is temporarily exhausted.",
        type: "staging_object_limit",
        retryable: true,
        exampleMessage: "too many attachment uploads are already in progress"
    },
    {
        status: 503,
        description: "Attachment staging cannot reserve enough free disk space.",
        type: "staging_space_low",
        retryable: true,
        exampleMessage: "attachment staging disk has insufficient free space"
    },
    {
        status: 503,
        description: "Attachment staging capacity could not be checked safely.",
        type: "staging_check_failed",
        retryable: true,
        exampleMessage: "upload staging capacity check failed"
    },
    {
        status: 413,
        description: "The RCS attachment exceeds the bounded background-dispatch byte budget.",
        type: "rcs_dispatch_too_large",
        retryable: false,
        exampleMessage: "RCS media exceeds the background dispatch byte budget"
    },
    {
        status: 503,
        description: "RCS background attachment-dispatch capacity is temporarily exhausted.",
        type: "rcs_dispatch_busy",
        retryable: true,
        exampleMessage: "RCS media dispatch capacity is temporarily exhausted"
    }
] as const satisfies readonly OperationErrorContract[];

/**
 * The slice of {@link ChatReader} the group-management ops need to read an updated chat
 * back. A narrow interface (not the concrete class) so it's trivially fakeable in tests;
 * `ChatReader` satisfies it structurally.
 */
export interface ChatBackReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
}

/** The narrow cache slice `new-chat` needs to persist a freshly created RCS conversation. */
export interface RcsChatCache {
    upsertConversation(conv: RcsSidecarConversation): void;
}

export interface ActionOperationDeps {
    sender: MessageSender;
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
}

/**
 * Wrap a send handler body so a retried request with the same `tempGuid` replays the first ack
 * rather than sending twice. No tempGuid (or no cache wired) → run the body directly, unchanged.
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
            ? Object.fromEntries(
                  Object.entries(payload).filter(([key]) => key !== "clientAttemptGeneration")
              )
            : payload;
    return deps.idempotency.run(
        tempGuid,
        idempotencyFingerprint(operation, semanticPayload),
        run as (lease: IdempotencyLease) => Promise<unknown>
    ) as Promise<T>;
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
 * The retired group-mutation protocol returned only an acknowledgement, so this compatibility
 * adapter retains its chat.db readback shape. Production never reaches the readback because the
 * helper transport is unavailable.
 */
function readChatBack(chatReader: ChatBackReader, guid: string): { chat: ReturnType<typeof serializeChat> } {
    const row = chatReader.getChatByGuid(guid);
    if (!row) throw new NotFoundError(`no chat with guid ${guid}`);
    const rowId = Number(row["ROWID"]);
    const participants = chatReader.getParticipants([rowId]).get(rowId) ?? [];
    return { chat: serializeChat(row, { participants }) };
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
 * routed through the messaging gateway. Production supports AppleScript for plain iMessage text
 * and the reviewed RCS sidecar where applicable. Retained helper-only compatibility actions fail
 * closed because the Private API transport is retired and never started.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender,
        rcsEnabled: () => deps.rcsEnabled?.() ?? false,
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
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
        const chat = deps.chatReader.getChatByGuid(chatGuid);
        if (
            chat?.["guid"] !== chatGuid ||
            chat["service_name"] !== "iMessage" ||
            Number(chat["style"]) !== 45
        ) {
            throw new IMessageTypingInvalidTargetError();
        }
        await typing.setTyping(chatGuid, active);
    };
    const setIMessageReadState = async (chatGuid: string, read: boolean): Promise<void> => {
        if (!isValidIMessageReadStateGuid(chatGuid)) throw new IMessageReadStateInvalidTargetError();
        const readState = deps.imessageReadState;
        if (!readState?.isConnected()) throw new IMessageReadStateUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper repeats exact-existing-chat validation before changing Messages.
        let chat: Record<string, unknown> | undefined;
        try {
            chat = deps.chatReader.getChatByGuid(chatGuid);
        } catch {
            // A failed read cannot prove the exact target, so nothing is dispatched.
            throw new IMessageReadStateUnavailableError();
        }
        if (
            chat?.["guid"] !== chatGuid ||
            chat["service_name"] !== "iMessage" ||
            Number(chat["style"]) !== 45
        ) {
            throw new IMessageReadStateInvalidTargetError();
        }
        await readState.setReadState(chatGuid, read);
    };
    const requirePerformedMessagingMutation = (result: MessagingMutationResult): void => {
        if (result.kind === "performed") return;
        if (result.kind === "unsupported") {
            throw new UnsupportedRcsActionError(result.action);
        }
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requirePerformedMessagingReaction = (result: MessagingReactionResult): SendResult => {
        if (result.kind === "performed") return result.result;
        if (result.kind === "unsupported") throw new UnsupportedRcsReactionError();
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingTextSend = (
        result: MessagingTextSendAdmission
    ): Extract<MessagingTextSendAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingNewChat = (
        result: MessagingNewChatAdmission
    ): Extract<MessagingNewChatAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingAttachment = (
        result: MessagingAttachmentAdmission
    ): Extract<MessagingAttachmentAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requirePerformedIMessageOnlyMutation = (result: MessagingIMessageOnlyResult): void => {
        if (result.kind === "performed") return;
        throw new UnsupportedRcsActionError(result.action);
    };
    const requirePerformedMessagingEdit = (result: MessagingEditResult): SendResult => {
        if (result.kind === "performed") return result.result;
        throw new UnsupportedRcsActionError(result.action);
    };

    return [
        defineContractOperation({
            name: "send-message",
            method: "POST",
            path: "/api/v1/message/text",
            auth: true,
            input: z.object({
                chatGuid: z.string().min(1),
                text: z.string().optional(),
                subject: z.string().optional(),
                effectId: z.string().optional(),
                selectedMessageGuid: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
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
            }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-message"),
            examples: [
                {
                    name: "sent-text",
                    input: { chatGuid: "iMessage;-;example-chat", text: "Hello", method: "apple-script" },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                },
                {
                    name: "sent-rcs-text",
                    input: {
                        chatGuid: "RCS;-;example-conversation",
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
            summary: "Send a text message; retired Private API-only fidelity returns unavailable",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const text = input.text;
                const mentions = input.mentions;
                const multipartParts = mentions && mentions.length > 0 && text
                    ? () => buildMentionParts(text, mentions)
                    : undefined;
                // Classify and admit RCS before reserving the durable tempGuid. The returned
                // dispatch is already bound to one transport and owns its uncertain-outcome rule.
                const admitted = requireAdmittedMessagingTextSend(
                    messagingGateway.admitTextSend(input, multipartParts)
                );
                // Dedup a retried send by tempGuid so the same message isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-message", input, lease =>
                    admitted.dispatch(lease)
                );
            }
        }),
        defineContractOperation({
            name: "new-chat",
            method: "POST",
            path: "/api/v1/chat/new",
            auth: true,
            input: z.object({
                addresses: z.array(z.string().min(1)).min(1),
                message: z.string().min(1),
                service: z.string().optional(),
                method: z.string().optional(),
                tempGuid: TempGuidInputSchema.optional(),
                clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
            }).superRefine((input, context) => {
                if ((input.service ?? "").toUpperCase() === "RCS" && input.addresses.length !== 1) {
                    context.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ["addresses"],
                        message: "RCS chat creation requires exactly one address"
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
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "RCS;-;example-conversation",
                        tempGuid: "client-generated-id",
                        attemptGuid: "00000000-0000-4000-8000-000000000001",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Create an RCS chat or, when separately admitted, one plain one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                if ((input.service ?? "").toUpperCase() !== "RCS" && !deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage new-chat retry protection is unavailable"
                    );
                }
                // Service classification and bridge admission occur before the durable tempGuid
                // reservation. The bound gateway dispatch owns conversation creation/caching and
                // the initial message's uncertain-outcome rule.
                const admitted = requireAdmittedMessagingNewChat(
                    messagingGateway.admitNewChat(input)
                );
                return withIdempotency(deps, input.tempGuid, "new-chat", input, lease =>
                    admitted.dispatch(lease)
                );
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
                        chatGuid: "RCS;-;example-conversation",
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
                    firstName: z.string().optional(),
                    lastName: z.string().optional(),
                    organization: z.string().optional(),
                    phones: z.array(z.object({ number: z.string().min(1), label: z.string().optional() })).optional(),
                    emails: z.array(z.object({ address: z.string().min(1), label: z.string().optional() })).optional(),
                    // Send fidelity, carried through exactly like send-attachment.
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
                }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-contact", ATTACHMENT_DISPATCH_ERRORS),
            examples: [
                {
                    name: "sent-rcs-contact",
                    input: {
                        chatGuid: "RCS;-;example-conversation",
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
            summary: "Send an RCS contact card; iMessage contact attachments require the retired Private API",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const admitted = requireAdmittedMessagingAttachment(
                    messagingGateway.admitAttachmentSend(input.chatGuid)
                );
                // Server-side vCard assembly: the client sends structured fields, we build a
                // standards-correct .vcf and route the bytes through the SAME attachment pipeline
                // send-attachment uses. RCS remains live; the retained iMessage branch fails closed
                // at the retired Private API transport.
                const contact: ContactCardV1 = {
                    firstName: input.firstName,
                    lastName: input.lastName,
                    organization: input.organization,
                    phones: input.phones,
                    emails: input.emails
                };
                const data = Buffer.from(buildVCard(contact), "utf8").toString("base64");
                const name = contactFileName(contact);
                // Dedup a retried contact send by tempGuid so the same card isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-contact", input, lease =>
                    admitted.dispatch(
                        {
                            name,
                            dataBase64: data,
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
                        chatGuid: "RCS;-;example-conversation",
                        reactionType: "love",
                        messageGuid: "example-message-guid"
                    },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                }
            ],
            summary: "Send an RCS reaction or a separately gated classic iMessage tapback on exact part zero",
            handler: async (_ctx, input) => {
                return requirePerformedMessagingReaction(await messagingGateway.sendReaction({
                    chatGuid: input.chatGuid,
                    messageGuid: input.messageGuid,
                    reactionType: input.reactionType,
                    reactionEmoji: input.reactionEmoji,
                    partIndex: input.partIndex
                }));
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
                    input: { guid: "RCS;-;example-conversation" },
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
                    input: { guid: "RCS;-;example-conversation" },
                    output: { read: true }
                }
            ],
            summary: "Mark an RCS chat read or use the separately gated read state of an existing one-to-one iMessage chat",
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
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                editedText: z.string(),
                backwardsCompatText: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
            }),
            outputSchema: SendResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["edit-message"]],
            summary: "Retired Private API compatibility route; RCS message editing is unsupported",
            handler: async (_ctx, input) => {
                return requirePerformedMessagingEdit(await messagingGateway.editMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    editedText: input.editedText,
                    backwardsCompatText: input.backwardsCompatText,
                    partIndex: input.partIndex
                }));
            }
        }),
        defineContractOperation({
            name: "unsend-message",
            method: "POST",
            path: "/api/v1/message/:guid/unsend",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
            }),
            outputSchema: UnsentResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["unsend-message"]],
            summary: "Retired Private API compatibility route; RCS unsend is unsupported",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(await messagingGateway.unsendMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    partIndex: input.partIndex
                }));
                return { unsent: true as const };
            }
        }),
        // ── Retired Private API group-management compatibility routes ─────────────
        defineContractOperation({
            name: "rename-chat",
            method: "PUT",
            path: "/api/v1/chat/:guid",
            auth: true,
            // displayName may be empty (clearing a group's custom name is valid in iMessage).
            input: z.object({ guid: z.string().min(1), displayName: z.string() }),
            outputSchema: ChatReadBackResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["rename-chat"], CHAT_READBACK_NOT_FOUND_ERROR],
            summary: "Retired Private API compatibility route for renaming an iMessage group",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(
                    await messagingGateway.renameChat(input.guid, input.displayName)
                );
                return readChatBack(deps.chatReader, input.guid);
            }
        }),
        defineContractOperation({
            name: "update-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participant/:action",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                action: z.enum(["add", "remove"]),
                address: z.string().min(1)
            }),
            outputSchema: ChatReadBackResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["update-participant"], CHAT_READBACK_NOT_FOUND_ERROR],
            summary: "Retired Private API compatibility route for iMessage group participants",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(
                    await messagingGateway.updateParticipant(input.guid, input.action, input.address)
                );
                return readChatBack(deps.chatReader, input.guid);
            }
        }),
        defineContractOperation({
            name: "leave-chat",
            method: "POST",
            path: "/api/v1/chat/:guid/leave",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: LeftResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["leave-chat"]],
            summary: "Retired Private API compatibility route for leaving an iMessage group",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(await messagingGateway.leaveChat(input.guid));
                return { left: true as const };
            }
        }),
        defineContractOperation({
            // The SET counterpart is the multipart route in `groupIconRoutes.ts` (an uploaded image
            // can't ride the JSON operation layer); removal has no body, so it's a plain operation.
            name: "remove-group-icon",
            method: "DELETE",
            path: "/api/v1/chat/:guid/icon",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: RemovedResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["remove-group-icon"]],
            summary: "Retired Private API compatibility route for removing an iMessage group photo",
            handler: async (_ctx, input) => {
                // Preserve the legacy empty-path request shape; the retired transport rejects it.
                requirePerformedIMessageOnlyMutation(
                    await messagingGateway.removeGroupIcon(input.guid)
                );
                return { removed: true as const };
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
                requirePerformedIMessageOnlyMutation(await messagingGateway.deleteMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    partIndex: input.partIndex
                }));
                return { deleted: true as const };
            }
        })
    ];
}
