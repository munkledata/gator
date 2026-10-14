import {
    AdminDashboardOperations,
    CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    SCHEDULED_MESSAGE_FIXTURE,
    UPDATED_SCHEDULED_MESSAGE_FIXTURE,
    UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    CreateScheduledMessageInputSchema,
    DeleteAllScheduledMessagesInputSchema,
    DeleteAllScheduledMessagesResultSchema,
    DeleteScheduledMessageInputSchema,
    DeleteScheduledMessageResultSchema,
    ListScheduledMessagesInputSchema,
    ListScheduledMessagesResultSchema,
    ScheduledMessageIntervalTypeSchema,
    ScheduledMessageMethodSchema,
    ScheduledMessageResultSchema,
    ScheduledMessageScheduleInputSchema,
    ScheduledMessageScheduleResultSchema,
    ScheduledMessageUuidSchema,
    ScheduledUnixMillisecondsSchema,
    UpdateScheduledMessageInputSchema,
    type CreateScheduledMessageContractInput,
    type ScheduledMessageResult
} from "@bluebubbles/admin-contract";
import type { ScheduledMessageV1 } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { Logger } from "../../core/logger";
import { formatSafeErrorMetadata } from "../../core/safeError";
import { isRcsChatGuid } from "../../rcs/rcsProviderIdentity";
import {
    SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE,
    ScheduledMessageNotEditableError,
    prepareScheduledMessageUpdate,
    type CreateScheduledMessage,
    type ScheduledMessage,
    type ScheduledMessageStore,
    type UpdateScheduledMessage
} from "../../scheduled/ScheduledMessage";
import { validateNarrowScheduledAttachment } from "../../scheduled/NarrowScheduledAttachment";

export interface ScheduledOperationDeps {
    store: ScheduledMessageStore;
    /** Deterministic clock seam for future-time validation. */
    now?: () => number;
    /** Notify live clients after (and only after) a scheduled-message mutation is durable. */
    onChange?: () => void | Promise<void>;
    /** Narrow helper admission; absent in tests/older hosts means scheduled files stay closed. */
    canSendNarrowAttachment?: () => boolean;
    isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    supportsNarrowPdf?: () => boolean;
    supportsNarrowCaption?: () => boolean;
}

export {
    CreateScheduledMessageInputSchema,
    DeleteAllScheduledMessagesInputSchema,
    DeleteAllScheduledMessagesResultSchema,
    DeleteScheduledMessageInputSchema,
    DeleteScheduledMessageResultSchema,
    ListScheduledMessagesInputSchema,
    ListScheduledMessagesResultSchema,
    ScheduledMessageIntervalTypeSchema,
    ScheduledMessageMethodSchema,
    ScheduledMessageResultSchema,
    ScheduledMessageScheduleInputSchema,
    ScheduledMessageScheduleResultSchema,
    ScheduledMessageUuidSchema,
    ScheduledUnixMillisecondsSchema,
    UpdateScheduledMessageInputSchema
};

type ScheduledMessageMethod = NonNullable<ScheduledMessageResult["method"]>;

interface FidelityFields<Attachment extends string | null = string> {
    subject?: string;
    method?: ScheduledMessageMethod;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
    attachmentName?: Attachment;
    attachmentData?: Attachment;
}

interface FidelityEnvelope<Attachment extends string | null = string> extends FidelityFields<Attachment> {
    payload?: FidelityFields<Attachment>;
}

const preferNested = <T>(nested: T | undefined, flat: T | undefined): T | undefined =>
    nested !== undefined ? nested : flat;

function effectiveFidelity<Attachment extends string | null>(
    input: FidelityEnvelope<Attachment>
): FidelityFields<Attachment> {
    const payload = input.payload ?? {};
    return {
        subject: preferNested(payload.subject, input.subject),
        method: preferNested(payload.method, input.method),
        effectId: preferNested(payload.effectId, input.effectId),
        selectedMessageGuid: preferNested(payload.selectedMessageGuid, input.selectedMessageGuid),
        partIndex: preferNested(payload.partIndex, input.partIndex),
        attachmentName: preferNested(payload.attachmentName, input.attachmentName),
        attachmentData: preferNested(payload.attachmentData, input.attachmentData)
    };
}

function appleScriptCannotHonor(fields: FidelityFields<string | null>): boolean {
    return Boolean(
        fields.attachmentName ||
        fields.subject ||
        fields.effectId ||
        fields.selectedMessageGuid ||
        fields.partIndex !== undefined
    );
}

function badRequest(message: string): Error {
    return Object.assign(new Error(message), { status: 400, type: "invalid_scheduled_message" });
}

const RCS_CHAT_NOT_SCHEDULABLE = "scheduled messages cannot be sent to RCS chats";

/** The scheduler sends only through Messages on this Mac (AppleScript), which cannot reach an RCS chat. */
function assertNotRcsChat(chatGuid: string): void {
    if (isRcsChatGuid(chatGuid)) throw badRequest(RCS_CHAT_NOT_SCHEDULABLE);
}

function scheduledMessageNotFound(): Error {
    return Object.assign(new Error("no such scheduled message"), {
        status: 404,
        type: "scheduled_message_not_found"
    });
}

function assertAppleScriptCompatible(fields: FidelityFields<string | null>): void {
    if (fields.method === "apple-script" && appleScriptCannotHonor(fields)) {
        throw badRequest("apple-script cannot send attachments or subject/effect/reply fidelity");
    }
}

function assertScheduledMessageFinalState(message: Readonly<ScheduledMessage>, removingAttachment: boolean): void {
    assertNotRcsChat(message.chatGuid);
    if (!message.text && !message.attachmentName) {
        throw badRequest(
            removingAttachment
                ? "text is required when removing the existing attachment"
                : "text or an attachment is required"
        );
    }
    assertAppleScriptCompatible(message);
}

/** A notification failure must never turn an already-persisted mutation into an API failure. */
async function notifyChange(deps: ScheduledOperationDeps, logger: Logger): Promise<void> {
    if (!deps.onChange) return;
    try {
        await deps.onChange();
    } catch (error) {
        logger.error(
            `scheduled-message-update notification failed after persistence; ${formatSafeErrorMetadata(error)}`
        );
    }
}

/** Flatten the nested-or-flat create input to the store's CreateScheduledMessage. */
function normalizeCreate(d: CreateScheduledMessageContractInput, nowMs: number): CreateScheduledMessage {
    const p = d.payload ?? {};
    const fidelity = effectiveFidelity(d);
    const chatGuid = p.chatGuid ?? d.chatGuid;
    const text = p.message ?? p.text ?? d.text ?? d.message ?? "";
    const narrowAttachment = fidelity.method === "narrow-attachment";
    if (!chatGuid || (!text && !narrowAttachment)) {
        throw badRequest("chatGuid and text are required");
    }
    if (d.scheduledFor <= nowMs) {
        throw badRequest("scheduledFor must be strictly in the future");
    }
    assertNotRcsChat(chatGuid);
    return {
        chatGuid,
        text,
        scheduledFor: d.scheduledFor,
        schedule: d.schedule,
        ...fidelity,
        // The new mode is a fixed narrow command, never the retired generic Private API.
        method: narrowAttachment ? "narrow-attachment" : "apple-script"
    };
}

/** Shared typed/legacy boundary: validate either accepted wire shape, then flatten it for storage. */
export function parseScheduledMessageCreate(input: unknown, nowMs: number): CreateScheduledMessage {
    const parsed = CreateScheduledMessageInputSchema.safeParse(input);
    if (!parsed.success) {
        throw Object.assign(new Error(parsed.error.message), { status: 400, type: "validation" });
    }
    return normalizeCreate(parsed.data, nowMs);
}

const INVALID_SCHEDULED_MESSAGE_ERROR = {
    status: 400,
    description: "The schedule is invalid or requests unsupported send fidelity.",
    type: "invalid_scheduled_message",
    retryable: false,
    exampleMessage: "scheduledFor must be strictly in the future",
    additionalPublicMessages: [
        "apple-script cannot send attachments or subject/effect/reply fidelity",
        "new scheduled messages support plain-text apple-script delivery only",
        "private-api scheduled delivery is retired; convert the message to apple-script",
        "scheduled attachments cannot be added or replaced because Private API is retired",
        "subject, effect, and reply fidelity cannot be added because Private API is retired",
        "chatGuid and text are required",
        "text is required when removing the existing attachment",
        "text or an attachment is required",
        "scheduled attachment requires an existing one-to-one iMessage chat",
        "scheduled attachments cannot be edited",
        "scheduled attachments support one-time plain sends only",
        "scheduled attachment caption is invalid",
        "scheduled attachment filename is invalid",
        "scheduled attachment must be a JPEG, PNG, or PDF",
        "scheduled attachment data must be canonical base64 no larger than 512 KiB",
        "scheduled attachment exceeds the 512 KiB limit",
        "scheduled attachment type does not match its file contents",
        RCS_CHAT_NOT_SCHEDULABLE
    ]
} as const satisfies OperationErrorContract;

const SCHEDULED_ATTACHMENT_UNAVAILABLE_ERROR = {
    status: 503,
    description: "The narrow iMessage attachment helper is unavailable.",
    type: "scheduled_attachment_unavailable",
    retryable: false,
    exampleMessage: "scheduled iMessage attachment capability is unavailable"
} as const satisfies OperationErrorContract;

const SCHEDULED_MESSAGE_NOT_FOUND_ERROR = {
    status: 404,
    description: "No scheduled message has that identifier.",
    type: "scheduled_message_not_found",
    retryable: false,
    exampleMessage: "no such scheduled message"
} as const satisfies OperationErrorContract;

const SCHEDULED_MESSAGE_NOT_EDITABLE_ERROR = {
    status: 409,
    description: "Only a pending scheduled message can be edited.",
    type: "scheduled_message_not_editable",
    retryable: false,
    exampleMessage: "only pending scheduled messages can be edited"
} as const satisfies OperationErrorContract;

const SCHEDULED_MESSAGE_IN_FLIGHT_ERROR = {
    status: 409,
    description: "A dispatch already in progress cannot be cancelled.",
    type: "scheduled_message_in_flight",
    retryable: false,
    exampleMessage: "scheduled message dispatch is already in progress"
} as const satisfies OperationErrorContract;

/** Pick only frozen ScheduledMessageV1 fields; persistence bookkeeping never reaches the wire. */
function serializeScheduledMessage(message: ScheduledMessage): ScheduledMessageResult {
    const result = {
        id: message.id,
        chatGuid: message.chatGuid,
        text: message.text,
        scheduledFor: message.scheduledFor,
        status: message.status,
        ...(message.schedule !== undefined ? { schedule: message.schedule } : {}),
        ...(message.subject !== undefined ? { subject: message.subject } : {}),
        ...(message.method !== undefined ? { method: message.method } : {}),
        ...(message.effectId !== undefined ? { effectId: message.effectId } : {}),
        ...(message.selectedMessageGuid !== undefined ? { selectedMessageGuid: message.selectedMessageGuid } : {}),
        ...(message.partIndex !== undefined ? { partIndex: message.partIndex } : {}),
        ...(message.sentAt !== undefined ? { sentAt: message.sentAt } : {}),
        ...(message.attachmentName !== undefined ? { attachmentName: message.attachmentName } : {}),
        ...(message.status === "failed" ? { error: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE } : {})
    } satisfies ScheduledMessageV1;
    return result;
}

export function buildScheduledOperations(deps: ScheduledOperationDeps): Operation[] {
    const now = deps.now ?? Date.now;
    const createScheduledMessageContract = AdminDashboardOperations.createScheduledMessage;
    const updateScheduledMessageContract = AdminDashboardOperations.updateScheduledMessage;
    const listScheduledMessagesContract = AdminDashboardOperations.listScheduledMessages;
    const deleteScheduledMessageContract = AdminDashboardOperations.deleteScheduledMessage;
    const deleteAllScheduledMessagesContract = AdminDashboardOperations.deleteAllScheduledMessages;
    return [
        defineContractOperation({
            ...createScheduledMessageContract,
            auth: true,
            input: createScheduledMessageContract.inputSchema,
            outputSchema: createScheduledMessageContract.outputSchema,
            errors: [INVALID_SCHEDULED_MESSAGE_ERROR, SCHEDULED_ATTACHMENT_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "one-time-message",
                    summary: "Schedule a one-time AppleScript message",
                    input: CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
                    output: SCHEDULED_MESSAGE_FIXTURE
                }
            ],
            summary: "Schedule a message for a future time (one-time or recurring)",
            handler: async (ctx, input) => {
                const normalized = parseScheduledMessageCreate(input, now());
                if (normalized.method === "narrow-attachment") {
                    try {
                        validateNarrowScheduledAttachment({
                            ...normalized,
                            attachmentName: normalized.attachmentName!,
                            attachmentData: normalized.attachmentData!
                        });
                    } catch (error) {
                        throw badRequest(error instanceof Error ? error.message : "scheduled attachment is invalid");
                    }
                    let existingChat = false;
                    let allowed = false;
                    try {
                        existingChat = deps.isExistingOneToOneIMessageChat?.(normalized.chatGuid) === true;
                        allowed =
                            deps.canSendNarrowAttachment?.() === true &&
                            (normalized.attachmentName?.toLowerCase().endsWith(".pdf") !== true ||
                                deps.supportsNarrowPdf?.() === true) &&
                            (normalized.text.length === 0 || deps.supportsNarrowCaption?.() === true);
                    } catch {
                        // Runtime admission callbacks are observational; never reflect their errors.
                    }
                    if (!existingChat) {
                        throw badRequest("scheduled attachment requires an existing one-to-one iMessage chat");
                    }
                    if (!allowed) {
                        throw Object.assign(new Error("scheduled iMessage attachment capability is unavailable"), {
                            status: 503,
                            type: "scheduled_attachment_unavailable"
                        });
                    }
                }
                const created = await deps.store.create(normalized);
                await notifyChange(deps, ctx.logger);
                return serializeScheduledMessage(created);
            }
        }),
        defineContractOperation({
            ...updateScheduledMessageContract,
            auth: true,
            input: updateScheduledMessageContract.inputSchema,
            outputSchema: updateScheduledMessageContract.outputSchema,
            errors: [
                INVALID_SCHEDULED_MESSAGE_ERROR,
                SCHEDULED_MESSAGE_NOT_FOUND_ERROR,
                SCHEDULED_MESSAGE_NOT_EDITABLE_ERROR
            ],
            examples: [
                {
                    name: "edit-message-text",
                    summary: "Edit a pending scheduled message",
                    input: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
                    output: UPDATED_SCHEDULED_MESSAGE_FIXTURE
                }
            ],
            summary: "Edit a scheduled message in place",
            handler: async (ctx, input) => {
                const p = input.payload ?? {};
                const fidelity = effectiveFidelity(input);
                const existing = await deps.store.get(input.id);
                if (!existing) throw scheduledMessageNotFound();
                if (existing.method === "narrow-attachment") throw badRequest("scheduled attachments cannot be edited");
                if (existing.status !== "pending") throw new ScheduledMessageNotEditableError();
                if (input.scheduledFor !== undefined && input.scheduledFor <= now()) {
                    throw badRequest("scheduledFor must be strictly in the future");
                }
                const patch: UpdateScheduledMessage = {
                    chatGuid: preferNested(p.chatGuid, input.chatGuid),
                    text: preferNested(p.message ?? p.text, input.text ?? input.message),
                    scheduledFor: input.scheduledFor,
                    schedule: input.schedule,
                    ...fidelity
                };
                const hasMutation = Object.values(patch).some(value => value !== undefined);
                const assertFinalState = (message: Readonly<ScheduledMessage>): void =>
                    assertScheduledMessageFinalState(message, patch.attachmentName === null);

                // Preserve the existing request-time error order, then repeat the same assertion at
                // the store's atomic write point. The second check sees any update that committed
                // after this preflight and prevents two valid patches from combining into bad state.
                assertFinalState(prepareScheduledMessageUpdate(existing, patch).updated);
                const updated = await deps.store.update(input.id, patch, assertFinalState);
                if (!updated) throw scheduledMessageNotFound();
                if (hasMutation) await notifyChange(deps, ctx.logger);
                return serializeScheduledMessage(updated);
            }
        }),
        defineContractOperation({
            ...listScheduledMessagesContract,
            auth: true,
            input: listScheduledMessagesContract.inputSchema,
            outputSchema: listScheduledMessagesContract.outputSchema,
            examples: [
                {
                    name: "pending-messages",
                    input: {},
                    output: { scheduledMessages: [SCHEDULED_MESSAGE_FIXTURE] }
                }
            ],
            summary: "List scheduled messages",
            handler: async () => ({
                scheduledMessages: (await deps.store.list()).map(serializeScheduledMessage)
            })
        }),
        defineContractOperation({
            ...deleteScheduledMessageContract,
            auth: true,
            input: deleteScheduledMessageContract.inputSchema,
            outputSchema: deleteScheduledMessageContract.outputSchema,
            errors: [SCHEDULED_MESSAGE_NOT_FOUND_ERROR, SCHEDULED_MESSAGE_IN_FLIGHT_ERROR],
            examples: [
                {
                    name: "delete-one",
                    input: { id: SCHEDULED_MESSAGE_FIXTURE.id },
                    output: { removed: true }
                }
            ],
            summary: "Delete a scheduled message",
            handler: async (ctx, input) => {
                if (!(await deps.store.delete(input.id))) {
                    throw scheduledMessageNotFound();
                }
                await notifyChange(deps, ctx.logger);
                return { removed: true as const };
            }
        }),
        defineContractOperation({
            ...deleteAllScheduledMessagesContract,
            auth: true,
            input: deleteAllScheduledMessagesContract.inputSchema,
            outputSchema: deleteAllScheduledMessagesContract.outputSchema,
            errors: [SCHEDULED_MESSAGE_IN_FLIGHT_ERROR],
            examples: [
                {
                    name: "delete-all",
                    input: {},
                    output: { removed: 2 }
                }
            ],
            summary: "Delete all scheduled messages",
            handler: async ctx => {
                const removed = await deps.store.deleteAll();
                if (removed > 0) await notifyChange(deps, ctx.logger);
                return { removed };
            }
        })
    ];
}
