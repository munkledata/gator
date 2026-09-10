import {
    AdminDashboardOperations,
    CREATE_WEBHOOK_INPUT_FIXTURE,
    DELETE_WEBHOOK_SUCCESS_FIXTURE,
    LIST_WEBHOOKS_SUCCESS_FIXTURE,
    UPDATED_WEBHOOK_FIXTURE,
    UPDATE_WEBHOOK_INPUT_FIXTURE,
    WEBHOOK_FIXTURE,
    CreateWebhookInputSchema,
    DeleteWebhookInputSchema,
    DeleteWebhookResultSchema,
    ListWebhooksInputSchema,
    ListWebhooksResultSchema,
    UpdateWebhookInputSchema,
    WebhookResultSchema,
    type WebhookResult
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { SECRET_STORAGE_UNAVAILABLE_ERROR } from "../operationErrors";
import type { Webhook, WebhookStore } from "../../webhooks/Webhook";

export interface WebhookOperationDeps {
    store: WebhookStore;
}

export {
    CreateWebhookInputSchema,
    DeleteWebhookInputSchema,
    DeleteWebhookResultSchema,
    ListWebhooksInputSchema,
    ListWebhooksResultSchema,
    UpdateWebhookInputSchema,
    WebhookResultSchema
};

const WEBHOOK_NOT_FOUND_ERROR = {
    status: 404,
    description: "No webhook has that identifier.",
    type: "webhook_not_found",
    retryable: false,
    exampleMessage: "no such webhook"
} as const satisfies OperationErrorContract;

/** Select the safe wire fields explicitly; never spread a store record containing `secret`. */
export function serializeWebhook(webhook: Webhook): WebhookResult {
    return {
        id: webhook.id,
        url: webhook.url,
        events: [...webhook.events],
        createdAt: webhook.createdAt,
        lastUsedAt: webhook.lastUsedAt ?? null,
        secretConfigured: Boolean(webhook.secret)
    };
}

/** Shared by first-class routes and the still-live dashboard compatibility dispatcher. */
export function webhookNotFound(): Error {
    return Object.assign(new Error("no such webhook"), {
        status: 404,
        type: "webhook_not_found"
    });
}

export function buildWebhookOperations(deps: WebhookOperationDeps): Operation[] {
    const createWebhookContract = AdminDashboardOperations.createWebhook;
    const updateWebhookContract = AdminDashboardOperations.updateWebhook;
    const listWebhooksContract = AdminDashboardOperations.listWebhooks;
    const deleteWebhookContract = AdminDashboardOperations.deleteWebhook;
    return [
        defineContractOperation({
            ...createWebhookContract,
            auth: true,
            adminOnly: true,
            input: createWebhookContract.inputSchema,
            outputSchema: createWebhookContract.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "signed-message-webhook",
                    input: CREATE_WEBHOOK_INPUT_FIXTURE,
                    output: WEBHOOK_FIXTURE
                }
            ],
            summary: "Register a local-admin managed webhook",
            handler: async (_ctx, input) =>
                serializeWebhook(
                    await deps.store.create({
                        url: input.url,
                        events: input.events ?? [],
                        ...(input.secret !== undefined ? { secret: input.secret } : {})
                    })
                )
        }),
        defineContractOperation({
            ...updateWebhookContract,
            auth: true,
            adminOnly: true,
            input: updateWebhookContract.inputSchema,
            outputSchema: updateWebhookContract.outputSchema,
            errors: [WEBHOOK_NOT_FOUND_ERROR, SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "change-subscriptions",
                    input: UPDATE_WEBHOOK_INPUT_FIXTURE,
                    output: UPDATED_WEBHOOK_FIXTURE
                }
            ],
            summary: "Update a webhook in place",
            handler: async (_ctx, input) => {
                const updated = await deps.store.update(input.id, {
                    url: input.url,
                    events: input.events,
                    secret: input.secret
                });
                if (!updated) throw webhookNotFound();
                return serializeWebhook(updated);
            }
        }),
        defineContractOperation({
            ...listWebhooksContract,
            auth: true,
            adminOnly: true,
            input: listWebhooksContract.inputSchema,
            outputSchema: listWebhooksContract.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "registered-webhooks",
                    input: {},
                    output: LIST_WEBHOOKS_SUCCESS_FIXTURE
                }
            ],
            summary: "List local-admin managed webhooks",
            handler: async () => ({
                webhooks: (await deps.store.list()).map(serializeWebhook)
            })
        }),
        defineContractOperation({
            ...deleteWebhookContract,
            auth: true,
            adminOnly: true,
            input: DeleteWebhookInputSchema,
            outputSchema: DeleteWebhookResultSchema,
            errors: [WEBHOOK_NOT_FOUND_ERROR],
            examples: [
                {
                    name: "delete-one",
                    input: { id: WEBHOOK_FIXTURE.id },
                    output: DELETE_WEBHOOK_SUCCESS_FIXTURE
                }
            ],
            summary: "Delete a webhook",
            handler: async (_ctx, input) => {
                if (!(await deps.store.delete(input.id))) throw webhookNotFound();
                return { removed: true as const };
            }
        })
    ];
}
