import type { ChatV1 } from '@bluebubbles/protocol';
import type {
    CreateScheduledMessageInput as SharedCreateScheduledMessageInput,
    DeleteAllScheduledMessagesResult,
    DeleteScheduledMessageResult,
    ScheduledMessageResult,
    UpdateScheduledMessageInput as SharedUpdateScheduledMessageInput
} from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { withTimeout } from './TimeoutUtils';

export type { DeleteAllScheduledMessagesResult, DeleteScheduledMessageResult };

/** Flat JSON body accepted by POST /api/v1/scheduled-message. */
export type CreateScheduledMessageInput = SharedCreateScheduledMessageInput;
export type ScheduledMessage = ScheduledMessageResult;
export type ScheduledMessageSchedule = NonNullable<ScheduledMessage['schedule']>;
export type ScheduledMessageSendMethod = NonNullable<CreateScheduledMessageInput['method']>;

/** Match the dashboard's existing bounded visible wait for local status reads. */
export const SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS = 4_000;
export const SCHEDULED_MESSAGE_TIMEOUT_MESSAGE =
    'The scheduled-message request timed out; its outcome could not be confirmed.';

/**
 * Release visible UI ownership without abandoning the already-admitted physical request. withTimeout
 * keeps that promise observed after timeout. Only the list read uses it.
 */
function withScheduledMessageVisibleTimeout<T>(start: () => Promise<T>): Promise<T> {
    return withTimeout(
        Promise.resolve().then(start),
        SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS,
        new Error(SCHEDULED_MESSAGE_TIMEOUT_MESSAGE)
    );
}

/**
 * Flat JSON patch accepted by PUT /api/v1/scheduled-message/:id.
 *
 * Omitted fields are intentionally preserved by the daemon. Existing legacy attachments may be
 * preserved by omission or removed with two nulls; the retired Private API cannot replace them.
 */
export type UpdateScheduledMessageInput = Omit<SharedUpdateScheduledMessageInput, 'id'>;

/** Load chats with participants so unnamed group choices can have truthful labels. */
export async function listChatsForScheduling(): Promise<ChatV1[]> {
    return (await adminContractClient.queryChats()).chats;
}

export async function listScheduledMessages(): Promise<ScheduledMessage[]> {
    return (await withScheduledMessageVisibleTimeout(() => adminContractClient.listScheduledMessages()))
        .scheduledMessages;
}

/**
 * Create and change go through the desktop shell, which asks on the Mac first (the daemon sends a
 * scheduled message later without asking again). Both wait for the answer however long the owner
 * takes: the request cannot be cancelled once the shell has it.
 */
export async function createScheduledMessage(input: CreateScheduledMessageInput): Promise<ScheduledMessage> {
    return await adminContractClient.createScheduledMessage(input);
}

export async function updateScheduledMessage(
    id: string,
    input: UpdateScheduledMessageInput
): Promise<ScheduledMessage> {
    return await adminContractClient.updateScheduledMessage({ ...input, id });
}

export async function deleteScheduledMessage(id: string): Promise<DeleteScheduledMessageResult> {
    return await adminContractClient.deleteScheduledMessage({ id });
}

export async function deleteAllScheduledMessages(): Promise<DeleteAllScheduledMessagesResult> {
    return await adminContractClient.deleteAllScheduledMessages();
}
