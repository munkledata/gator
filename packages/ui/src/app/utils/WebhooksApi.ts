import type {
    CreateWebhookInput,
    DeleteWebhookResult,
    UpdateWebhookInput as SharedUpdateWebhookInput,
    WebhookResult
} from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';

export type {
    CreateWebhookInput,
    DeleteWebhookResult,
    WebhookResult as WebhookItem
} from '@bluebubbles/admin-contract';

/** Omitted fields are preserved by the daemon; null explicitly clears the signing secret. */
export type UpdateWebhookInput = Omit<SharedUpdateWebhookInput, 'id'>;

export async function listWebhooks(): Promise<WebhookResult[]> {
    return (await adminContractClient.listWebhooks()).webhooks;
}

export async function createWebhook(input: CreateWebhookInput): Promise<WebhookResult> {
    return await adminContractClient.createWebhook(input);
}

export async function updateWebhook(
    id: string,
    input: UpdateWebhookInput
): Promise<WebhookResult> {
    return await adminContractClient.updateWebhook({ ...input, id });
}

export async function deleteWebhook(id: string): Promise<DeleteWebhookResult> {
    return await adminContractClient.deleteWebhook({ id });
}
