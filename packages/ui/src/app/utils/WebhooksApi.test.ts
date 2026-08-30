import { beforeEach, describe, expect, it, vi } from "vitest";

const {
    requestMock,
    listWebhooksMock,
    createWebhookMock,
    updateWebhookMock,
    deleteWebhookMock
} = vi.hoisted(() => ({
    requestMock: vi.fn(),
    listWebhooksMock: vi.fn(),
    createWebhookMock: vi.fn(),
    updateWebhookMock: vi.fn(),
    deleteWebhookMock: vi.fn()
}));

vi.mock("lib/apiClient", () => ({ apiClient: { request: requestMock } }));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        listWebhooks: listWebhooksMock,
        createWebhook: createWebhookMock,
        updateWebhook: updateWebhookMock,
        deleteWebhook: deleteWebhookMock
    }
}));

import {
    createWebhook,
    deleteWebhook,
    listWebhooks,
    updateWebhook,
    type CreateWebhookInput,
    type UpdateWebhookInput,
    type WebhookItem
} from "./WebhooksApi";

const WEBHOOK_ID = "842b9cf8-4278-4ed1-98d8-c085bdb7874e";

const webhook = (): WebhookItem => ({
    id: WEBHOOK_ID,
    url: "https://hooks.example.com/bluebubbles",
    events: ["new-message"],
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
    secretConfigured: true
});

beforeEach(() => vi.clearAllMocks());

describe("WebhooksApi", () => {
    it("delegates all four operations to the strict shared client without raw requests", async () => {
        const listed = { webhooks: [webhook()] };
        const created = webhook();
        const updated = { ...webhook(), events: ["*"] };
        const removed = { removed: true } as const;
        listWebhooksMock.mockResolvedValueOnce(listed);
        createWebhookMock.mockResolvedValueOnce(created);
        updateWebhookMock.mockResolvedValueOnce(updated);
        deleteWebhookMock.mockResolvedValueOnce(removed);

        const createInput: CreateWebhookInput = {
            url: "https://hooks.example.com/bluebubbles",
            events: ["new-message"],
            secret: "new-signing-secret"
        };
        const updateInput: UpdateWebhookInput = { events: ["*"] };

        await expect(listWebhooks()).resolves.toBe(listed.webhooks);
        await expect(createWebhook(createInput)).resolves.toBe(created);
        await expect(updateWebhook(WEBHOOK_ID, updateInput)).resolves.toBe(updated);
        await expect(deleteWebhook(WEBHOOK_ID)).resolves.toBe(removed);

        expect(listWebhooksMock).toHaveBeenCalledExactlyOnceWith();
        expect(createWebhookMock).toHaveBeenCalledExactlyOnceWith(createInput);
        expect(updateWebhookMock).toHaveBeenCalledExactlyOnceWith({
            id: WEBHOOK_ID,
            events: ["*"]
        });
        expect(updateWebhookMock.mock.calls[0]?.[0]).not.toBe(updateInput);
        expect(deleteWebhookMock).toHaveBeenCalledExactlyOnceWith({ id: WEBHOOK_ID });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("preserves shared-client rejection identity for every operation", async () => {
        const failures = [
            [listWebhooksMock, () => listWebhooks()],
            [createWebhookMock, () => createWebhook({ url: "https://hooks.example.com/create" })],
            [updateWebhookMock, () => updateWebhook(WEBHOOK_ID, { secret: null })],
            [deleteWebhookMock, () => deleteWebhook(WEBHOOK_ID)]
        ] as const;

        for (const [mock, invoke] of failures) {
            const failure = new Error("shared webhook failure");
            mock.mockRejectedValueOnce(failure);
            await expect(invoke()).rejects.toBe(failure);
        }
        expect(requestMock).not.toHaveBeenCalled();
    });
});
