import type { ChatV1 } from '@bluebubbles/protocol';
import type {
    CreateScheduledMessageInput as SharedCreateScheduledMessageInput,
    DeleteAllScheduledMessagesResult,
    DeleteScheduledMessageResult,
    ScheduledMessageResult,
    UpdateScheduledMessageInput as SharedUpdateScheduledMessageInput
} from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';

export type { DeleteAllScheduledMessagesResult, DeleteScheduledMessageResult };

/** Flat JSON body accepted by POST /api/v1/scheduled-message. */
export type CreateScheduledMessageInput = SharedCreateScheduledMessageInput;
export type ScheduledMessage = ScheduledMessageResult;
export type ScheduledMessageSchedule = NonNullable<ScheduledMessage['schedule']>;
export type ScheduledMessageSendMethod = NonNullable<CreateScheduledMessageInput['method']>;

/** Match the dashboard's existing bounded visible wait for local status/action requests. */
export const SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS = 4_000;
export const SCHEDULED_MESSAGE_TIMEOUT_MESSAGE =
    'The scheduled-message request timed out; its outcome could not be confirmed.';

/**
 * Release visible UI ownership without abandoning the already-admitted physical request. The race
 * keeps that promise observed after timeout; create callers reconcile server truth and block a
 * duplicate attempt because cancellation cannot prove whether persistence already completed.
 */
async function withScheduledMessageVisibleTimeout<T>(start: () => Promise<T>): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new Error(SCHEDULED_MESSAGE_TIMEOUT_MESSAGE)),
            SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS
        );
    });
    try {
        return await Promise.race([Promise.resolve().then(start), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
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

export async function createScheduledMessage(input: CreateScheduledMessageInput): Promise<ScheduledMessage> {
    return await withScheduledMessageVisibleTimeout(() => adminContractClient.createScheduledMessage(input));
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
